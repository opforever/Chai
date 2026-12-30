import { buildCharacterSystemPrompt, enforceWordLimit } from '../core/characterPrompt.js';
import {
  assemblePromptContext,
  evictExcessFacts,
  trimWorkingWindow,
} from '../core/memoryEngine.js';
import { memoryConfigFromSettings } from '../core/settings.js';
import type { Character, MemorySnapshot } from '../core/types.js';
import {
  addMemoryFacts,
  appendActivityLog,
  appendMemoryMessage,
  archiveMemoryMessages,
  deleteMemoryFacts,
  getAppSettings,
  getCharacter,
  getMemoryState,
  listActiveMemoryScopes,
  listActiveWorkingMessages,
  listMemoryFacts,
  touchFactsAccessed,
  upsertMemoryState,
} from './db.js';
import {
  consolidateMemoryWithLLM,
  extractDurableFactsWithLLM,
  generateCharacterReply,
} from './tokenHarbor.js';

export async function getMemorySnapshot(
  characterId: string,
  scopeKey: string
): Promise<MemorySnapshot | null> {
  const [character, settings] = await Promise.all([
    getCharacter(characterId),
    getAppSettings(),
  ]);
  if (!character) return null;

  const memConfig = memoryConfigFromSettings(settings);
  const [state, workingMessages, facts] = await Promise.all([
    getMemoryState(characterId, scopeKey),
    listActiveWorkingMessages(characterId, scopeKey),
    listMemoryFacts(characterId, scopeKey),
  ]);

  const assembled = assemblePromptContext({
    systemPrompt: buildCharacterSystemPrompt(character, 'User'),
    rollingSummary: state.rolling_summary,
    facts,
    workingMessages,
    currentUserMessage: { authorName: 'User', content: '' },
    config: memConfig,
  });

  return {
    character_id: characterId,
    scope_key: scopeKey,
    state,
    workingMessages,
    facts,
    budget: assembled.budget,
  };
}

export async function consolidateScopeMemory(
  characterId: string,
  scopeKey: string,
  force = false
): Promise<MemorySnapshot | null> {
  const [character, settings] = await Promise.all([
    getCharacter(characterId),
    getAppSettings(),
  ]);
  if (!character) return null;

  const memConfig = memoryConfigFromSettings(settings);
  const [state, activeMessages, facts] = await Promise.all([
    getMemoryState(characterId, scopeKey),
    listActiveWorkingMessages(characterId, scopeKey),
    listMemoryFacts(characterId, scopeKey),
  ]);

  let updatedState = state;
  const trimResult = trimWorkingWindow(activeMessages, memConfig);

  const shouldCompact =
    trimResult.evicted.length > 0 ||
    (force && activeMessages.length > 4);

  if (shouldCompact) {
    const toEvict =
      trimResult.evicted.length > 0
        ? trimResult.evicted
        : activeMessages.slice(0, Math.max(1, activeMessages.length - 4));

    const nextSummary = await consolidateMemoryWithLLM({
      existingSummary: state.rolling_summary,
      evictedMessages: toEvict,
      characterName: character.name,
      maxSummaryTokens: memConfig.maxSummaryTokens,
    });

    await archiveMemoryMessages(
      toEvict.map((m) => m.id),
      { characterId, scopeKey }
    );
    updatedState = await upsertMemoryState({
      ...state,
      rolling_summary: nextSummary,
      last_consolidated_at: new Date().toISOString(),
    });
  }

  // Enforce Tier 3 fact store ceiling
  const { evictedIds } = evictExcessFacts(facts, memConfig.maxStoredFacts);
  if (evictedIds.length > 0) {
    await deleteMemoryFacts(evictedIds);
  }

  return getMemorySnapshot(characterId, scopeKey);
}

export interface ChatTurnResult {
  reply: string;
  model: string;
  latencyMs: number;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  snapshot?: MemorySnapshot;
}

export async function chatWithCharacter(params: {
  characterId: string;
  scopeKey: string;
  authorId: string;
  authorName: string;
  content: string;
  discordMessageId?: string | null;
  replyToId?: string | null;
  skipSnapshot?: boolean;
  scheduleBackground?: (task: Promise<void>) => void;
  onReplyReady?: (info: {
    reply: string;
    model: string;
    latencyMs: number;
    usage: ChatTurnResult['usage'];
    character: Character;
  }) => Promise<void> | void;
}): Promise<ChatTurnResult> {
  const [character, settings] = await Promise.all([
    getCharacter(params.characterId),
    getAppSettings(),
  ]);
  if (!character) {
    throw new Error('Character not found.');
  }

  const memConfig = memoryConfigFromSettings(settings);
  const cleanInput = params.content.trim();
  if (!cleanInput) {
    throw new Error('Message content cannot be empty.');
  }

  const [state, activeMessages, facts] = await Promise.all([
    getMemoryState(character.id, params.scopeKey),
    listActiveWorkingMessages(character.id, params.scopeKey),
    listMemoryFacts(character.id, params.scopeKey),
  ]);

  const systemPrompt = buildCharacterSystemPrompt(character, params.authorName);
  const assembled = assemblePromptContext({
    systemPrompt,
    rollingSummary: state.rolling_summary,
    facts,
    workingMessages: activeMessages,
    currentUserMessage: {
      authorName: params.authorName,
      content: cleanInput,
    },
    config: memConfig,
  });

  if (assembled.injectedFacts.length > 0) {
    void touchFactsAccessed(assembled.injectedFacts.map((f) => f.id)).catch(() => {});
  }

  const completion = await generateCharacterReply(
    assembled.messages,
    character.answer_length
  );
  const boundedReply = enforceWordLimit(completion.content, character.answer_length);

  // Deliver reply immediately to caller (e.g. Discord webhook) before background compaction/extraction
  if (params.onReplyReady) {
    await params.onReplyReady({
      reply: boundedReply,
      model: completion.model,
      latencyMs: completion.latencyMs,
      usage: completion.usage,
      character,
    });
  }

  // Persist user turn and assistant turn with strictly increasing timestamps
  const userCreatedAt = new Date().toISOString();
  const userMsg = await appendMemoryMessage({
    character_id: character.id,
    scope_key: params.scopeKey,
    role: 'user',
    author_id: params.authorId,
    author_name: params.authorName,
    content: cleanInput,
    discord_message_id: params.discordMessageId ?? null,
    reply_to_id: params.replyToId ?? null,
    created_at: userCreatedAt,
  });

  const assistantCreatedAt = new Date(
    Math.max(Date.now(), Date.parse(userMsg.created_at) + 1)
  ).toISOString();
  await appendMemoryMessage({
    character_id: character.id,
    scope_key: params.scopeKey,
    role: 'assistant',
    author_id: character.id,
    author_name: character.name,
    content: boundedReply,
    discord_message_id: null,
    reply_to_id: userMsg.id,
    created_at: assistantCreatedAt,
  });

  const finalizeMemoryTask = (async () => {
    // Re-read latest DB state & active working window so concurrent turns never clobber summaries/counts
    const [latestState, latestActive] = await Promise.all([
      getMemoryState(character.id, params.scopeKey),
      listActiveWorkingMessages(character.id, params.scopeKey),
    ]);
    const trimAfterTurn = trimWorkingWindow(latestActive, memConfig);

    const compactionPromise =
      trimAfterTurn.evicted.length > 0
        ? consolidateMemoryWithLLM({
            existingSummary: latestState.rolling_summary,
            evictedMessages: trimAfterTurn.evicted,
            characterName: character.name,
            maxSummaryTokens: memConfig.maxSummaryTokens,
          })
        : Promise.resolve(latestState.rolling_summary);

    const extractionPromise = extractDurableFactsWithLLM({
      userMessage: cleanInput,
      assistantReply: boundedReply,
      authorName: params.authorName,
      characterName: character.name,
    });

    const [nextSummary, extracted] = await Promise.all([
      compactionPromise,
      extractionPromise,
    ]);

    const didCompact = trimAfterTurn.evicted.length > 0;
    const lastConsolidated = didCompact
      ? new Date().toISOString()
      : latestState.last_consolidated_at;

    await Promise.all([
      didCompact
        ? archiveMemoryMessages(
            trimAfterTurn.evicted.map((m) => m.id),
            { characterId: character.id, scopeKey: params.scopeKey }
          )
        : Promise.resolve(),
      upsertMemoryState({
        ...latestState,
        rolling_summary: nextSummary,
        total_turns: latestState.total_turns + 1,
        last_consolidated_at: lastConsolidated,
      }),
    ]);

    if (extracted.length > 0) {
      await addMemoryFacts(character.id, params.scopeKey, extracted);
      const allFacts = await listMemoryFacts(character.id, params.scopeKey);
      const { evictedIds } = evictExcessFacts(
        allFacts,
        memConfig.maxStoredFacts
      );
      if (evictedIds.length > 0) {
        await deleteMemoryFacts(evictedIds);
      }
    }
  })();

  if (params.scheduleBackground && params.skipSnapshot) {
    params.scheduleBackground(
      finalizeMemoryTask.catch((err) => {
        void appendActivityLog({
          level: 'warn',
          source: 'system',
          title: `Memory finalization warning (${character.name})`,
          detail: (err as Error).message || 'Failed to finalize memory turn.',
          character_name: character.name,
        });
      })
    );
  } else {
    await finalizeMemoryTask;
  }

  const snapshot = params.skipSnapshot
    ? undefined
    : (await getMemorySnapshot(character.id, params.scopeKey)) ?? undefined;

  return {
    reply: boundedReply,
    model: completion.model,
    latencyMs: completion.latencyMs,
    usage: completion.usage,
    snapshot,
  };
}

export async function runCronMemoryConsolidation(): Promise<{
  processedScopes: number;
}> {
  const scopes = await listActiveMemoryScopes();
  let processedScopes = 0;
  for (const s of scopes) {
    await consolidateScopeMemory(s.character_id, s.scope_key, false);
    processedScopes += 1;
  }
  return { processedScopes };
}
