import type { WorkingMemoryConfig } from './memoryEngine.js';
import type { AppSettings } from './types.js';

export const DEFAULT_APP_SETTINGS: AppSettings = {
  debateMaxRounds: 25,
  debateDefaultRounds: 3,
  debateMinTurnWords: 55,
  debateDelayMs: 400,
  aiProvider: 'tokenharbor',
  tokenHarborBaseUrl: '',
  tokenHarborModel: '',
  electronHubBaseUrl: '',
  electronHubModel: '',
  aiTemperature: 0.85,
  aiTimeoutMs: 15000,
  memoryMaxWorkingMessages: 36,
  memoryMaxWorkingTokens: 9000,
  memoryMaxSummaryTokens: 1800,
  memoryMaxStoredFacts: 120,
  memoryMaxInjectedFacts: 20,
  memoryMaxFactsTokens: 1200,
  memoryMaxTotalInputTokens: 64000,
  memoryConsolidationThreshold: 6,
  defaultGuildId: '',
  discordTestChannelId: '',
  publicAppUrl: '',
  allowPlainMentionInDiscord: true,
  quoteSlashTalkPrompt: true,
};

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Number(n.toFixed(2))));
}

function cleanText(raw: unknown, fallback: string, maxLen = 300): string {
  if (typeof raw !== 'string') return fallback;
  return raw.trim().slice(0, maxLen);
}

function cleanUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return fallback;
  return trimmed.slice(0, 300);
}

export function sanitizeAppSettings(
  input: Partial<AppSettings> | Record<string, unknown> | null | undefined,
  base: AppSettings = DEFAULT_APP_SETTINGS
): AppSettings {
  const src = (input || {}) as Record<string, unknown>;
  const debateMaxRounds = clampInt(src.debateMaxRounds, base.debateMaxRounds, 1, 10000);
  const debateDefaultRounds = clampInt(
    src.debateDefaultRounds,
    base.debateDefaultRounds,
    1,
    debateMaxRounds
  );

  const memoryMaxWorkingMessages = clampInt(
    src.memoryMaxWorkingMessages,
    base.memoryMaxWorkingMessages,
    4,
    500
  );
  const memoryMaxWorkingTokens = clampInt(
    src.memoryMaxWorkingTokens,
    base.memoryMaxWorkingTokens,
    400,
    128000
  );
  const memoryMaxSummaryTokens = clampInt(
    src.memoryMaxSummaryTokens,
    base.memoryMaxSummaryTokens,
    150,
    32000
  );
  const memoryMaxStoredFacts = clampInt(
    src.memoryMaxStoredFacts,
    base.memoryMaxStoredFacts,
    5,
    1000
  );
  const memoryMaxInjectedFacts = clampInt(
    src.memoryMaxInjectedFacts,
    base.memoryMaxInjectedFacts,
    0,
    Math.max(1, memoryMaxStoredFacts)
  );
  const memoryMaxFactsTokens = clampInt(
    src.memoryMaxFactsTokens,
    base.memoryMaxFactsTokens,
    100,
    16000
  );
  const memoryMaxTotalInputTokens = clampInt(
    src.memoryMaxTotalInputTokens,
    base.memoryMaxTotalInputTokens,
    1200,
    200000
  );
  const memoryConsolidationThreshold = clampInt(
    src.memoryConsolidationThreshold,
    base.memoryConsolidationThreshold,
    1,
    100
  );

  return {
    debateMaxRounds,
    debateDefaultRounds,
    debateMinTurnWords: clampInt(src.debateMinTurnWords, base.debateMinTurnWords, 15, 500),
    debateDelayMs: clampInt(src.debateDelayMs, base.debateDelayMs, 0, 30000),
    aiProvider:
      src.aiProvider === 'electronhub' || src.aiProvider === 'tokenharbor'
        ? src.aiProvider
        : base.aiProvider,
    tokenHarborBaseUrl: cleanUrl(src.tokenHarborBaseUrl, base.tokenHarborBaseUrl),
    tokenHarborModel: cleanText(src.tokenHarborModel, base.tokenHarborModel, 160),
    electronHubBaseUrl: cleanUrl(src.electronHubBaseUrl, base.electronHubBaseUrl),
    electronHubModel: cleanText(src.electronHubModel, base.electronHubModel, 160),
    aiTemperature: clampFloat(src.aiTemperature, base.aiTemperature, 0, 2),
    aiTimeoutMs: clampInt(src.aiTimeoutMs, base.aiTimeoutMs, 3000, 60000),
    memoryMaxWorkingMessages,
    memoryMaxWorkingTokens,
    memoryMaxSummaryTokens,
    memoryMaxStoredFacts,
    memoryMaxInjectedFacts,
    memoryMaxFactsTokens,
    memoryMaxTotalInputTokens,
    memoryConsolidationThreshold,
    defaultGuildId: cleanText(src.defaultGuildId, base.defaultGuildId, 64),
    discordTestChannelId: cleanText(src.discordTestChannelId, base.discordTestChannelId, 64),
    publicAppUrl: cleanUrl(src.publicAppUrl, base.publicAppUrl),
    allowPlainMentionInDiscord:
      typeof src.allowPlainMentionInDiscord === 'boolean'
        ? src.allowPlainMentionInDiscord
        : base.allowPlainMentionInDiscord,
    quoteSlashTalkPrompt:
      typeof src.quoteSlashTalkPrompt === 'boolean'
        ? src.quoteSlashTalkPrompt
        : base.quoteSlashTalkPrompt,
    updated_at: typeof src.updated_at === 'string' ? src.updated_at : base.updated_at,
  };
}

export function memoryConfigFromSettings(settings: AppSettings): WorkingMemoryConfig {
  return {
    maxWorkingMessages: settings.memoryMaxWorkingMessages,
    maxWorkingTokens: settings.memoryMaxWorkingTokens,
    maxSummaryTokens: settings.memoryMaxSummaryTokens,
    maxStoredFacts: settings.memoryMaxStoredFacts,
    maxInjectedFacts: settings.memoryMaxInjectedFacts,
    maxFactsTokens: settings.memoryMaxFactsTokens,
    maxTotalInputTokens: settings.memoryMaxTotalInputTokens,
    consolidationThreshold: settings.memoryConsolidationThreshold,
  };
}
