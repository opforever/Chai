import type {
  ChatCompletionMessage,
  MemoryBudgetBreakdown,
  MemoryFact,
  MemoryMessage,
} from './types.js';

export interface WorkingMemoryConfig {
  /** Max active messages retained in Tier 1 hot working window */
  maxWorkingMessages: number;
  /** Max tokens allowed in Tier 1 hot working window */
  maxWorkingTokens: number;
  /** Hard cap for Tier 2 rolling episodic summary */
  maxSummaryTokens: number;
  /** Max number of Tier 3 long-term facts stored per character+scope */
  maxStoredFacts: number;
  /** Max number of Tier 3 facts injected into a single prompt */
  maxInjectedFacts: number;
  /** Max tokens allowed for injected Tier 3 facts */
  maxFactsTokens: number;
  /** Absolute total input token ceiling across system + memory + turn */
  maxTotalInputTokens: number;
  /** Number of evicted turns that trigger summary consolidation */
  consolidationThreshold: number;
}

export const DEFAULT_MEMORY_CONFIG: WorkingMemoryConfig = {
  maxWorkingMessages: 36,
  maxWorkingTokens: 9000,
  maxSummaryTokens: 1800,
  maxStoredFacts: 120,
  maxInjectedFacts: 20,
  maxFactsTokens: 1200,
  maxTotalInputTokens: 64000,
  consolidationThreshold: 6,
};

/**
 * Deterministic token estimator (~3.5 chars per token + 4 overhead tokens).
 */
export function estimateTokens(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return Math.ceil(cleaned.length / 3.5) + 4;
}

/**
 * Truncates text safely so its estimated tokens never exceed maxTokens.
 */
export function clampTextToTokens(text: string, maxTokens: number): string {
  const cleaned = text.trim();
  if (!cleaned || maxTokens <= 5) return '';
  if (estimateTokens(cleaned) <= maxTokens) return cleaned;

  // Ensure even with "..." (3 chars), total length <= (maxTokens - 4) * 3.5
  const rawMaxChars = Math.floor((maxTokens - 4) * 3.5) - 3;
  if (rawMaxChars < 4) return '';

  const sliced = cleaned.slice(0, rawMaxChars);
  const lastSpace = sliced.lastIndexOf(' ');
  const safeCut = lastSpace > rawMaxChars * 0.6 ? sliced.slice(0, lastSpace) : sliced;
  return `${safeCut.trim()}...`;
}

export interface TrimWindowResult {
  kept: MemoryMessage[];
  evicted: MemoryMessage[];
  keptTokens: number;
}

/**
 * Tier 1 Enforcer: Strictly bounds the working window by BOTH message count and token budget.
 * Never overflows maxWorkingMessages or maxWorkingTokens.
 */
export function trimWorkingWindow(
  messages: MemoryMessage[],
  config: WorkingMemoryConfig = DEFAULT_MEMORY_CONFIG
): TrimWindowResult {
  if (messages.length === 0) {
    return { kept: [], evicted: [], keptTokens: 0 };
  }

  if (config.maxWorkingMessages <= 0 || config.maxWorkingTokens < 10) {
    return { kept: [], evicted: messages, keptTokens: 0 };
  }

  const singleMsgCap =
    config.maxWorkingTokens >= 16
      ? Math.floor(config.maxWorkingTokens * 0.65)
      : config.maxWorkingTokens;

  const normalized = messages.map((m) => {
    const safeContent =
      estimateTokens(m.content) > config.maxWorkingTokens
        ? clampTextToTokens(m.content, singleMsgCap)
        : m.content;
    const tokenCount = estimateTokens(safeContent);
    return {
      ...m,
      content: safeContent,
      token_count: tokenCount,
    };
  });

  const kept: MemoryMessage[] = [];
  let keptTokens = 0;

  // Walk newest -> oldest so most recent context always wins
  for (let i = normalized.length - 1; i >= 0; i--) {
    const msg = normalized[i];
    const wouldExceedCount = kept.length >= config.maxWorkingMessages;
    const wouldExceedTokens = keptTokens + msg.token_count > config.maxWorkingTokens;

    if (wouldExceedCount || wouldExceedTokens) {
      const evicted = normalized.slice(0, i + 1);
      return { kept, evicted, keptTokens };
    }

    kept.unshift(msg);
    keptTokens += msg.token_count;
  }

  return { kept, evicted: [], keptTokens };
}

/**
 * Deterministic Tier 2 compressor used as fallback or pre-compaction when LLM is unavailable.
 * Guarantees summary stays strictly <= maxSummaryTokens.
 */
export function compactSummaryFallback(
  existingSummary: string,
  evictedMessages: MemoryMessage[],
  maxSummaryTokens: number = DEFAULT_MEMORY_CONFIG.maxSummaryTokens
): string {
  const newLines = evictedMessages.map((m) => {
    const snippet = clampTextToTokens(m.content.replace(/\s+/g, ' '), 28);
    return `${m.author_name}: ${snippet}`;
  });

  const existingClean = existingSummary.trim();
  const combined = [existingClean, ...newLines].filter(Boolean).join(' | ');
  if (estimateTokens(combined) <= maxSummaryTokens) {
    return combined;
  }

  // Split existing prose summaries by sentence/pipe boundaries so prior memory is never dropped all at once
  const existingSegments = existingClean
    ? existingClean
        .split(/\s*\|\s*|(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const segments = [...existingSegments, ...newLines];
  const kept: string[] = [];
  for (let i = segments.length - 1; i >= 0; i--) {
    const candidate = [segments[i], ...kept].join(' | ');
    if (estimateTokens(candidate) <= maxSummaryTokens) {
      kept.unshift(segments[i]);
    } else {
      break;
    }
  }

  if (kept.length === 0) {
    return clampTextToTokens(combined, maxSummaryTokens);
  }
  return clampTextToTokens(kept.join(' | '), maxSummaryTokens);
}

function tokenizeWords(input: string): Set<string> {
  return new Set(
    input
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3)
  );
}

/**
 * Returns true when a candidate fact is an exact or near-duplicate (Jaccard >= 0.72)
 * of any existing fact, preventing paraphrased duplicates from filling the fact store.
 */
export function isNearDuplicateFact(
  candidateText: string,
  existingTexts: string[],
  threshold = 0.72
): boolean {
  const norm = candidateText.trim().toLowerCase();
  if (!norm) return true;
  const candidateTokens = tokenizeWords(norm);

  for (const existing of existingTexts) {
    const existingNorm = existing.trim().toLowerCase();
    if (!existingNorm) continue;
    if (existingNorm === norm) return true;
    if (
      norm.length >= 16 &&
      existingNorm.length >= 16 &&
      (existingNorm.includes(norm) || norm.includes(existingNorm))
    ) {
      return true;
    }

    if (candidateTokens.size === 0) continue;
    const existingTokens = tokenizeWords(existingNorm);
    if (existingTokens.size === 0) continue;

    let intersection = 0;
    for (const w of candidateTokens) {
      if (existingTokens.has(w)) intersection += 1;
    }
    const union = candidateTokens.size + existingTokens.size - intersection;
    if (union > 0 && intersection / union >= threshold) {
      return true;
    }
  }
  return false;
}

/**
 * Scores a Tier 3 fact by query relevance, importance (1-10), and recency decay.
 */
export function scoreFactRelevance(
  fact: MemoryFact,
  queryText: string,
  nowMs: number = Date.now()
): number {
  const queryWords = tokenizeWords(queryText);
  const factWords = tokenizeWords(fact.fact_text);

  let overlap = 0;
  for (const word of queryWords) {
    if (factWords.has(word)) overlap += 1;
  }

  const relevanceScore = queryWords.size > 0 ? (overlap / Math.sqrt(queryWords.size)) * 4 : 0;
  const importanceScore = fact.importance * 0.8;
  const ageHours = Math.max(0, (nowMs - Date.parse(fact.last_accessed_at || fact.created_at)) / 3_600_000);
  const recencyScore = 2.0 * Math.exp(-ageHours / 72);
  const frequencyScore = Math.min(1.5, fact.access_count * 0.25);

  return relevanceScore + importanceScore + recencyScore + frequencyScore;
}

/**
 * Selects top-K Tier 3 facts strictly within maxFacts and maxFactsTokens.
 */
export function selectRelevantFacts(
  facts: MemoryFact[],
  queryText: string,
  config: WorkingMemoryConfig = DEFAULT_MEMORY_CONFIG,
  nowMs: number = Date.now()
): MemoryFact[] {
  if (facts.length === 0) return [];

  const scored = [...facts].sort(
    (a, b) => scoreFactRelevance(b, queryText, nowMs) - scoreFactRelevance(a, queryText, nowMs)
  );

  const selected: MemoryFact[] = [];
  let usedTokens = 0;

  for (const fact of scored) {
    if (selected.length >= config.maxInjectedFacts) break;
    const tokens = fact.token_count > 0 ? fact.token_count : estimateTokens(fact.fact_text);
    if (usedTokens + tokens > config.maxFactsTokens) continue;
    selected.push(fact);
    usedTokens += tokens;
  }

  return selected;
}

/**
 * Tier 3 Storage Evictor: prevents fact store from growing unboundedly in Supabase.
 * Keeps top maxStoredFacts based on importance, access count, and recency.
 */
export function evictExcessFacts(
  facts: MemoryFact[],
  maxStoredFacts: number = DEFAULT_MEMORY_CONFIG.maxStoredFacts,
  nowMs: number = Date.now()
): { kept: MemoryFact[]; evictedIds: string[] } {
  if (facts.length <= maxStoredFacts) {
    return { kept: facts, evictedIds: [] };
  }

  const ranked = [...facts].sort((a, b) => {
    const scoreA = scoreFactRelevance(a, '', nowMs);
    const scoreB = scoreFactRelevance(b, '', nowMs);
    return scoreB - scoreA;
  });

  const kept = ranked.slice(0, maxStoredFacts);
  const evictedIds = ranked.slice(maxStoredFacts).map((f) => f.id);
  return { kept, evictedIds };
}

export interface AssemblePromptParams {
  systemPrompt: string;
  rollingSummary: string;
  facts: MemoryFact[];
  workingMessages: MemoryMessage[];
  currentUserMessage: {
    authorName: string;
    content: string;
  };
  config?: WorkingMemoryConfig;
  nowMs?: number;
}

export interface AssembledPromptResult {
  messages: ChatCompletionMessage[];
  injectedFacts: MemoryFact[];
  budget: MemoryBudgetBreakdown;
}

/**
 * Assembles the final LLM message list while mathematically guaranteeing
 * total input tokens <= config.maxTotalInputTokens (no memory overflow ever).
 */
export function assemblePromptContext(params: AssemblePromptParams): AssembledPromptResult {
  const config = params.config ?? DEFAULT_MEMORY_CONFIG;
  const nowMs = params.nowMs ?? Date.now();

  const minTurnReserve = Math.min(450, Math.floor(config.maxTotalInputTokens * 0.25));
  const maxSystemCap = Math.max(200, config.maxTotalInputTokens - minTurnReserve);
  const safeSystem = clampTextToTokens(params.systemPrompt, maxSystemCap);
  const systemTokens = estimateTokens(safeSystem);

  const summaryCap = Math.min(
    config.maxSummaryTokens,
    Math.max(0, config.maxTotalInputTokens - systemTokens - 120)
  );
  const safeSummary = clampTextToTokens(params.rollingSummary || '', summaryCap);
  const summaryTokens = safeSummary ? estimateTokens(safeSummary) : 0;

  const factsCap = Math.min(
    config.maxFactsTokens,
    Math.max(0, config.maxTotalInputTokens - systemTokens - summaryTokens - 80)
  );
  const injectedFacts = selectRelevantFacts(
    params.facts,
    params.currentUserMessage.content,
    { ...config, maxFactsTokens: factsCap },
    nowMs
  );
  const factsBlock =
    injectedFacts.length > 0
      ? injectedFacts.map((f) => `- [${f.category}] ${f.fact_text}`).join('\n')
      : '';
  const factsTokens = factsBlock ? estimateTokens(factsBlock) : 0;

  const formattedCurrentTurn = `${params.currentUserMessage.authorName}: ${params.currentUserMessage.content}`;
  const turnCap = Math.min(
    700,
    Math.max(0, config.maxTotalInputTokens - systemTokens - summaryTokens - factsTokens)
  );
  const clampedCurrentTurn = clampTextToTokens(formattedCurrentTurn, turnCap);
  const currentTurnTokens = estimateTokens(clampedCurrentTurn);

  // Remaining budget strictly allocated to Tier 1 working window (never floors above remaining budget)
  const fixedTokens = systemTokens + summaryTokens + factsTokens + currentTurnTokens + 24;
  const availableWorkingBudget = Math.max(
    0,
    Math.min(config.maxWorkingTokens, config.maxTotalInputTokens - fixedTokens)
  );

  const boundedConfig: WorkingMemoryConfig = {
    ...config,
    maxWorkingTokens: availableWorkingBudget,
  };

  const trimmed = trimWorkingWindow(params.workingMessages, boundedConfig);
  const wasTrimmed =
    trimmed.evicted.length > 0 ||
    estimateTokens(params.systemPrompt) > maxSystemCap ||
    estimateTokens(params.rollingSummary) > summaryCap;

  const memorySections: string[] = [safeSystem];
  if (safeSummary) {
    memorySections.push(`## Episodic Conversation Summary\n${safeSummary}`);
  }
  if (factsBlock) {
    memorySections.push(`## Known Long-Term Facts\n${factsBlock}`);
  }

  const finalSystemContent = memorySections.join('\n\n');
  const messages: ChatCompletionMessage[] = [
    { role: 'system', content: finalSystemContent },
    ...trimmed.kept.map((m) => ({
      role: m.role,
      content:
        m.role === 'user' ? `${m.author_name}: ${m.content}` : m.content,
    })),
    { role: 'user', content: clampedCurrentTurn },
  ];

  const totalTokens =
    systemTokens + summaryTokens + factsTokens + trimmed.keptTokens + currentTurnTokens;
  const utilizationPct = Math.min(
    100,
    Math.round((totalTokens / config.maxTotalInputTokens) * 100)
  );

  return {
    messages,
    injectedFacts,
    budget: {
      systemTokens,
      summaryTokens,
      factsTokens,
      workingTokens: trimmed.keptTokens,
      currentTurnTokens,
      totalTokens,
      maxTotalTokens: config.maxTotalInputTokens,
      maxWorkingMessages: config.maxWorkingMessages,
      maxWorkingTokens: config.maxWorkingTokens,
      maxSummaryTokens: config.maxSummaryTokens,
      maxStoredFacts: config.maxStoredFacts,
      activeWorkingMessages: trimmed.kept.length,
      totalStoredFacts: params.facts.length,
      injectedFactsCount: injectedFacts.length,
      utilizationPct,
      wasTrimmed,
    },
  };
}
