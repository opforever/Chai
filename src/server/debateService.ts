import crypto from 'node:crypto';
import {
  ANSWER_LENGTH_WORD_LIMITS,
  buildDebateSystemPrompt,
  enforceWordLimit,
} from '../core/characterPrompt.js';
import {
  assemblePromptContext,
  clampTextToTokens,
  estimateTokens,
  trimWorkingWindow,
} from '../core/memoryEngine.js';
import { DEFAULT_APP_SETTINGS, memoryConfigFromSettings } from '../core/settings.js';
import type { Character, DebateResult, DebateTurn, MemoryMessage } from '../core/types.js';
import {
  appendActivityLog,
  appendMemoryMessage,
  archiveMemoryMessages,
  finishDebateSession,
  getAppSettings,
  getCharacter,
  getMemoryState,
  isDebateHalted,
  listActiveWorkingMessages,
  listMemoryFacts,
  startDebateSession,
  updateDebateSessionRound,
  upsertMemoryState,
} from './db.js';
import { consolidateMemoryWithLLM, generateCharacterReply } from './tokenHarbor.js';

export const DEFAULT_DEBATE_ROUNDS = DEFAULT_APP_SETTINGS.debateDefaultRounds;
export const DEFAULT_MAX_DEBATE_ROUNDS = DEFAULT_APP_SETTINGS.debateMaxRounds;

export function clampDebateRounds(
  raw: unknown,
  maxRounds = DEFAULT_MAX_DEBATE_ROUNDS,
  defaultRounds = DEFAULT_DEBATE_ROUNDS
): number {
  const safeMax = Math.max(1, Math.round(maxRounds));
  const safeDefault = Math.max(1, Math.min(safeMax, Math.round(defaultRounds)));
  if (raw === undefined || raw === null || raw === '') return safeDefault;
  const n = typeof raw === 'number' ? Math.round(raw) : Number(raw);
  if (!Number.isFinite(n)) return safeDefault;
  return Math.max(1, Math.min(safeMax, n));
}

async function interruptibleSleep(
  ms: number,
  debateId: string,
  scopeKey: string
): Promise<{ halted: boolean; haltedBy: string | null }> {
  if (ms <= 0) {
    return isDebateHalted(debateId, scopeKey);
  }
  const chunkMs = 200;
  let elapsed = 0;
  while (elapsed < ms) {
    const haltCheck = await isDebateHalted(debateId, scopeKey);
    if (haltCheck.halted) return haltCheck;
    const step = Math.min(chunkMs, ms - elapsed);
    await new Promise((r) => setTimeout(r, step));
    elapsed += step;
  }
  return isDebateHalted(debateId, scopeKey);
}

export async function runDebateTurn(params: {
  characterA: Character;
  characterB: Character;
  topic: string;
  round: number;
  totalRounds: number;
  speaker: 'A' | 'B';
  transcript: DebateTurn[];
  scopeKey: string;
  stanceA?: string;
  stanceB?: string;
}): Promise<DebateTurn> {
  const {
    characterA,
    characterB,
    topic,
    round,
    totalRounds,
    speaker,
    transcript,
    scopeKey,
    stanceA,
    stanceB,
  } = params;

  const activeChar = speaker === 'A' ? characterA : characterB;
  const opponent = speaker === 'A' ? characterB : characterA;
  const stanceHint = speaker === 'A' ? stanceA : stanceB;

  const [state, facts, settings] = await Promise.all([
    getMemoryState(activeChar.id, scopeKey),
    listMemoryFacts(activeChar.id, scopeKey),
    getAppSettings(),
  ]);
  const memConfig = memoryConfigFromSettings(settings);

  const systemPrompt = buildDebateSystemPrompt({
    character: activeChar,
    opponent,
    topic,
    round,
    totalRounds,
    speaker,
    stanceHint,
  });

  // Build alternating user/assistant history from transcript so far
  const lastTurn = transcript.length > 0 ? transcript[transcript.length - 1] : null;
  const priorTurns =
    lastTurn && lastTurn.character_id !== activeChar.id
      ? transcript.slice(0, -1)
      : transcript;

  const workingMessages: MemoryMessage[] = priorTurns.map((t, idx) => ({
    id: `debate-turn-${idx}`,
    character_id: activeChar.id,
    scope_key: scopeKey,
    role: t.character_id === activeChar.id ? 'assistant' : 'user',
    author_id: t.character_id,
    author_name: t.character_name,
    content: t.content,
    token_count: estimateTokens(t.content),
    discord_message_id: null,
    reply_to_id: null,
    is_archived: false,
    created_at: t.created_at,
  }));

  const currentUserMessage =
    lastTurn && lastTurn.character_id !== activeChar.id
      ? {
          authorName: lastTurn.character_name,
          content: `[Round ${round}/${totalRounds} — Respond directly to ${lastTurn.character_name}]\n${lastTurn.content}`,
        }
      : {
          authorName: 'Debate Moderator',
          content:
            round === 1
              ? `Begin Round 1/${totalRounds}. Present your opening argument on the topic: "${topic}".`
              : `Begin Round ${round}/${totalRounds} on "${topic}". Deliver your next point directly to ${opponent.name}.`,
        };

  const assembled = assemblePromptContext({
    systemPrompt,
    rollingSummary: state.rolling_summary,
    facts,
    workingMessages,
    currentUserMessage,
    config: memConfig,
  });

  const effectiveLength =
    activeChar.answer_length === 'short' ? 'medium' : activeChar.answer_length;
  const completion = await generateCharacterReply(assembled.messages, effectiveLength);
  const debateMinWords = Math.max(
    settings.debateMinTurnWords,
    ANSWER_LENGTH_WORD_LIMITS[activeChar.answer_length] ?? 50
  );
  const boundedReply = enforceWordLimit(
    completion.content,
    activeChar.answer_length,
    debateMinWords
  );

  return {
    round,
    speaker,
    character_id: activeChar.id,
    character_name: activeChar.name,
    avatar_url: activeChar.avatar_url,
    content: boundedReply,
    latency_ms: completion.latencyMs,
    total_tokens: completion.usage.total_tokens,
    created_at: new Date().toISOString(),
  };
}

export async function recordDebateInMemory(params: {
  characterA: Character;
  characterB: Character;
  topic: string;
  turns: DebateTurn[];
  scopeKey: string;
}): Promise<void> {
  const { characterA, characterB, topic, turns, scopeKey } = params;
  if (turns.length === 0) return;

  const settings = await getAppSettings();
  const memConfig = memoryConfigFromSettings(settings);

  const digest = turns
    .slice(-12)
    .map((t) => `[R${t.round}] ${t.character_name}: ${clampTextToTokens(t.content, 36)}`)
    .join('\n');

  const pairs: Array<{ char: Character; opponent: Character }> = [
    { char: characterA, opponent: characterB },
    { char: characterB, opponent: characterA },
  ];

  await Promise.all(
    pairs.map(async ({ char, opponent }) => {
      try {
        const myTurns = turns.filter((t) => t.character_id === char.id);
        const myClosing =
          myTurns[myTurns.length - 1]?.content ??
          `Debated ${opponent.name} on "${topic}".`;

        const userTs = new Date().toISOString();
        const userMsg = await appendMemoryMessage({
          character_id: char.id,
          scope_key: scopeKey,
          role: 'user',
          author_id: 'debate-moderator',
          author_name: `Debate vs ${opponent.name}`,
          content: clampTextToTokens(`Topic: "${topic}"\n${digest}`, 260),
          discord_message_id: null,
          reply_to_id: null,
          created_at: userTs,
        });

        const assistantTs = new Date(
          Math.max(Date.now(), Date.parse(userMsg.created_at) + 1)
        ).toISOString();
        await appendMemoryMessage({
          character_id: char.id,
          scope_key: scopeKey,
          role: 'assistant',
          author_id: char.id,
          author_name: char.name,
          content: clampTextToTokens(myClosing, 140),
          discord_message_id: null,
          reply_to_id: userMsg.id,
          created_at: assistantTs,
        });

        const [latestState, latestActive] = await Promise.all([
          getMemoryState(char.id, scopeKey),
          listActiveWorkingMessages(char.id, scopeKey),
        ]);
        const trimAfterTurn = trimWorkingWindow(latestActive, memConfig);

        let nextSummary = latestState.rolling_summary;
        let lastConsolidated = latestState.last_consolidated_at;
        if (trimAfterTurn.evicted.length > 0) {
          nextSummary = await consolidateMemoryWithLLM({
            existingSummary: latestState.rolling_summary,
            evictedMessages: trimAfterTurn.evicted,
            characterName: char.name,
            maxSummaryTokens: memConfig.maxSummaryTokens,
          });
          await archiveMemoryMessages(
            trimAfterTurn.evicted.map((m) => m.id),
            { characterId: char.id, scopeKey }
          );
          lastConsolidated = new Date().toISOString();
        }

        await upsertMemoryState({
          ...latestState,
          rolling_summary: nextSummary,
          total_turns: latestState.total_turns + 1,
          last_consolidated_at: lastConsolidated,
        });
      } catch (err) {
        await appendActivityLog({
          level: 'warn',
          source: 'system',
          title: `Debate memory sync warning (${char.name})`,
          detail: (err as Error).message || 'Could not record debate in memory.',
          character_name: char.name,
        });
      }
    })
  );
}

export async function runCharacterDebate(params: {
  debateId?: string;
  characterAId: string;
  characterBId: string;
  topic: string;
  rounds?: number;
  scopeKey?: string;
  channelId?: string | null;
  stanceA?: string;
  stanceB?: string;
  delayBetweenTurnsMs?: number;
  maxChunkDurationMs?: number;
  resumeFrom?: {
    nextRound: number;
    nextSpeaker: 'A' | 'B';
    priorTurns: DebateTurn[];
    priorTotalTokens: number;
    priorStartedAtMs: number;
  } | null;
  onTurnReady?: (turn: DebateTurn) => Promise<void> | void;
}): Promise<DebateResult> {
  const cleanTopic = params.topic.trim();
  if (cleanTopic.length < 3) {
    throw new Error('Debate topic must be at least 3 characters.');
  }
  if (params.characterAId === params.characterBId) {
    throw new Error('Select two different characters to debate.');
  }

  const [characterA, characterB, settings] = await Promise.all([
    getCharacter(params.characterAId),
    getCharacter(params.characterBId),
    getAppSettings(),
  ]);
  if (!characterA || !characterB) {
    throw new Error('One or both debate characters were not found.');
  }

  const rounds = clampDebateRounds(
    params.rounds,
    settings.debateMaxRounds,
    settings.debateDefaultRounds
  );
  const scopeKey = params.scopeKey?.trim() || 'sim:debate';
  const debateId = params.debateId || crypto.randomUUID();
  const delayMs =
    typeof params.delayBetweenTurnsMs === 'number'
      ? Math.max(0, params.delayBetweenTurnsMs)
      : params.channelId && params.channelId !== 'dm'
        ? settings.debateDelayMs
        : 0;

  const isResume = Boolean(params.resumeFrom);
  if (!isResume) {
    await startDebateSession({
      id: debateId,
      scopeKey,
      channelId: params.channelId ?? null,
      characterAName: characterA.name,
      characterBName: characterB.name,
      topic: cleanTopic,
      totalRounds: rounds,
    });
  }

  const turns: DebateTurn[] = [...(params.resumeFrom?.priorTurns ?? [])];
  const overallStartedAt = params.resumeFrom?.priorStartedAtMs ?? Date.now();
  const chunkStartedAt = Date.now();
  let totalTokens = params.resumeFrom?.priorTotalTokens ?? 0;
  let turnsThisChunk = 0;
  let halted = false;
  let haltedBy: string | null = null;
  let pausedForContinuation = false;
  let nextRound: number | undefined;
  let nextSpeaker: 'A' | 'B' | undefined;
  let errored = false;

  const startRound = Math.max(1, params.resumeFrom?.nextRound ?? 1);
  const startSpeaker: 'A' | 'B' = params.resumeFrom?.nextSpeaker ?? 'A';

  try {
    for (let round = startRound; round <= rounds; round++) {
      const speakers: Array<'A' | 'B'> =
        round === startRound && startSpeaker === 'B' ? ['B'] : ['A', 'B'];

      for (const speaker of speakers) {
        const preCheck = await isDebateHalted(debateId, scopeKey);
        if (preCheck.halted) {
          halted = true;
          haltedBy = preCheck.haltedBy;
          break;
        }

        if (
          typeof params.maxChunkDurationMs === 'number' &&
          params.maxChunkDurationMs > 0 &&
          turnsThisChunk > 0 &&
          Date.now() - chunkStartedAt >= params.maxChunkDurationMs
        ) {
          pausedForContinuation = true;
          nextRound = round;
          nextSpeaker = speaker;
          await updateDebateSessionRound(debateId, round, turns.length);
          break;
        }

        await updateDebateSessionRound(debateId, round, turns.length);

        const turn = await runDebateTurn({
          characterA,
          characterB,
          topic: cleanTopic,
          round,
          totalRounds: rounds,
          speaker,
          transcript: turns.slice(-24),
          scopeKey,
          stanceA: params.stanceA,
          stanceB: params.stanceB,
        });

        // Re-check immediately after LLM completion so /halt stops before posting to Discord
        const postCheck = await isDebateHalted(debateId, scopeKey);
        if (postCheck.halted) {
          halted = true;
          haltedBy = postCheck.haltedBy;
          break;
        }

        turns.push(turn);
        turnsThisChunk += 1;
        totalTokens += turn.total_tokens;
        await updateDebateSessionRound(debateId, round, turns.length);

        if (params.onTurnReady) {
          await params.onTurnReady(turn);
        }

        const isLastTurn = round === rounds && speaker === 'B';
        if (!isLastTurn && delayMs > 0) {
          const sleepCheck = await interruptibleSleep(delayMs, debateId, scopeKey);
          if (sleepCheck.halted) {
            halted = true;
            haltedBy = sleepCheck.haltedBy;
            break;
          }
        }
      }
      if (halted || pausedForContinuation) break;
    }

    if (!pausedForContinuation) {
      await recordDebateInMemory({
        characterA,
        characterB,
        topic: cleanTopic,
        turns,
        scopeKey,
      });
    }
  } catch (err) {
    errored = true;
    throw err;
  } finally {
    if (!pausedForContinuation) {
      await finishDebateSession(
        debateId,
        halted || errored ? 'halted' : 'completed',
        haltedBy ?? (errored ? 'Error (aborted)' : null)
      );
    }
  }

  return {
    id: debateId,
    topic: cleanTopic,
    rounds,
    characterA,
    characterB,
    turns,
    totalLatencyMs: Date.now() - overallStartedAt,
    totalTokens,
    halted,
    haltedBy,
    pausedForContinuation,
    nextRound,
    nextSpeaker,
  };
}
