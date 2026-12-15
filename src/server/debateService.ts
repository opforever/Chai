import crypto from 'node:crypto';
import {
  ANSWER_LENGTH_WORD_LIMITS,
  buildDebateSystemPrompt,
  enforceWordLimit,
} from '../core/characterPrompt.js';
import {
  assemblePromptContext,
  clampTextToTokens,
  DEFAULT_MEMORY_CONFIG,
  estimateTokens,
} from '../core/memoryEngine.js';
import type { Character, DebateResult, DebateTurn, MemoryMessage } from '../core/types.js';
import {
  appendActivityLog,
  appendMemoryMessage,
  getCharacter,
  getMemoryState,
  listActiveWorkingMessages,
  listMemoryFacts,
  upsertMemoryState,
} from './db.js';
import { consolidateMemoryWithLLM, generateCharacterReply } from './tokenHarbor.js';
import { trimWorkingWindow } from '../core/memoryEngine.js';
import { archiveMemoryMessages } from './db.js';

export const DEFAULT_DEBATE_ROUNDS = 2;
export const MAX_DEBATE_ROUNDS = 5;

export function clampDebateRounds(raw: unknown): number {
  const n = typeof raw === 'number' ? Math.round(raw) : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_DEBATE_ROUNDS;
  return Math.max(1, Math.min(MAX_DEBATE_ROUNDS, n));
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

  const [state, facts] = await Promise.all([
    getMemoryState(activeChar.id, scopeKey),
    listMemoryFacts(activeChar.id, scopeKey),
  ]);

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
    config: DEFAULT_MEMORY_CONFIG,
  });

  // Ensure even `short` characters have enough room (~45 words) for a coherent debate point
  const effectiveLength =
    activeChar.answer_length === 'short' ? 'medium' : activeChar.answer_length;
  const completion = await generateCharacterReply(assembled.messages, effectiveLength);
  const debateMinWords = Math.max(45, ANSWER_LENGTH_WORD_LIMITS[activeChar.answer_length] ?? 50);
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

  const digest = turns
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
          content: clampTextToTokens(`Topic: "${topic}"\n${digest}`, 220),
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
        const trimAfterTurn = trimWorkingWindow(latestActive, DEFAULT_MEMORY_CONFIG);

        let nextSummary = latestState.rolling_summary;
        let lastConsolidated = latestState.last_consolidated_at;
        if (trimAfterTurn.evicted.length > 0) {
          nextSummary = await consolidateMemoryWithLLM({
            existingSummary: latestState.rolling_summary,
            evictedMessages: trimAfterTurn.evicted,
            characterName: char.name,
            maxSummaryTokens: DEFAULT_MEMORY_CONFIG.maxSummaryTokens,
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
  characterAId: string;
  characterBId: string;
  topic: string;
  rounds?: number;
  scopeKey?: string;
  stanceA?: string;
  stanceB?: string;
  onTurnReady?: (turn: DebateTurn) => Promise<void> | void;
}): Promise<DebateResult> {
  const cleanTopic = params.topic.trim();
  if (cleanTopic.length < 3) {
    throw new Error('Debate topic must be at least 3 characters.');
  }
  if (params.characterAId === params.characterBId) {
    throw new Error('Select two different characters to debate.');
  }

  const [characterA, characterB] = await Promise.all([
    getCharacter(params.characterAId),
    getCharacter(params.characterBId),
  ]);
  if (!characterA || !characterB) {
    throw new Error('One or both debate characters were not found.');
  }

  const rounds = clampDebateRounds(params.rounds);
  const scopeKey = params.scopeKey?.trim() || 'sim:debate';
  const turns: DebateTurn[] = [];
  const startedAt = Date.now();
  let totalTokens = 0;

  for (let round = 1; round <= rounds; round++) {
    for (const speaker of ['A', 'B'] as const) {
      const turn = await runDebateTurn({
        characterA,
        characterB,
        topic: cleanTopic,
        round,
        totalRounds: rounds,
        speaker,
        transcript: turns,
        scopeKey,
        stanceA: params.stanceA,
        stanceB: params.stanceB,
      });
      turns.push(turn);
      totalTokens += turn.total_tokens;
      if (params.onTurnReady) {
        await params.onTurnReady(turn);
      }
    }
  }

  await recordDebateInMemory({
    characterA,
    characterB,
    topic: cleanTopic,
    turns,
    scopeKey,
  });

  return {
    id: crypto.randomUUID(),
    topic: cleanTopic,
    rounds,
    characterA,
    characterB,
    turns,
    totalLatencyMs: Date.now() - startedAt,
    totalTokens,
  };
}
