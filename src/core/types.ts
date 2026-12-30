export type CharacterGender = 'Male' | 'Female' | 'Non-binary' | 'Other';

export type AnswerLength = 'short' | 'medium' | 'long' | 'very_long';

export type LlmProvider = 'tokenharbor' | 'electronhub';

export type FactCategory =
  | 'user_trait'
  | 'relationship'
  | 'event'
  | 'preference'
  | 'lore'
  | 'general';

export interface Character {
  id: string;
  creator_user_id: string;
  creator_username: string;
  guild_id: string | null;
  name: string;
  avatar_url: string | null;
  personality_traits: string[];
  gender: CharacterGender;
  appearance: string;
  backstory: string;
  answer_length: AnswerLength;
  nsfw_enabled: boolean;
  speaking_style: string;
  example_dialogue: string;
  custom_instructions: string;
  discord_role_id: string | null;
  is_public: boolean;
  created_at: string;
  updated_at: string;
}

export interface CharacterRef {
  id: string;
  guild_id: string | null;
  name: string;
  discord_role_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface CharacterCreateInput {
  creator_user_id?: string;
  creator_username?: string;
  guild_id?: string | null;
  name: string;
  avatar_url?: string | null;
  personality_traits: string[];
  gender: CharacterGender;
  appearance: string;
  backstory: string;
  answer_length: AnswerLength;
  nsfw_enabled: boolean;
  speaking_style?: string;
  example_dialogue?: string;
  custom_instructions?: string;
  is_public?: boolean;
}

export interface CharacterDraft {
  id: string;
  user_id: string;
  username: string;
  guild_id: string | null;
  channel_id: string | null;
  avatar_url: string | null;
  name: string;
  personality_traits: string[];
  gender: CharacterGender;
  appearance: string;
  created_at: string;
  expires_at: string;
}

export interface MemoryMessage {
  id: string;
  character_id: string;
  scope_key: string;
  role: 'user' | 'assistant';
  author_id: string;
  author_name: string;
  content: string;
  token_count: number;
  discord_message_id: string | null;
  reply_to_id: string | null;
  is_archived: boolean;
  created_at: string;
}

export interface MemoryFact {
  id: string;
  character_id: string;
  scope_key: string;
  fact_text: string;
  category: FactCategory;
  importance: number;
  token_count: number;
  access_count: number;
  last_accessed_at: string;
  created_at: string;
}

export interface MemoryState {
  id: string;
  character_id: string;
  scope_key: string;
  rolling_summary: string;
  summary_tokens: number;
  total_turns: number;
  last_consolidated_at: string | null;
  updated_at: string;
}

export interface MemoryBudgetBreakdown {
  systemTokens: number;
  summaryTokens: number;
  factsTokens: number;
  workingTokens: number;
  currentTurnTokens: number;
  totalTokens: number;
  maxTotalTokens: number;
  maxWorkingMessages: number;
  maxWorkingTokens: number;
  maxSummaryTokens: number;
  maxStoredFacts: number;
  activeWorkingMessages: number;
  totalStoredFacts: number;
  injectedFactsCount: number;
  utilizationPct: number;
  wasTrimmed: boolean;
}

export interface MemorySnapshot {
  character_id: string;
  scope_key: string;
  state: MemoryState;
  workingMessages: MemoryMessage[];
  facts: MemoryFact[];
  budget: MemoryBudgetBreakdown;
}

export interface ChatCompletionMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChannelWebhookRecord {
  channel_id: string;
  guild_id: string | null;
  webhook_id: string;
  webhook_token: string;
  active_character_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface WebhookMessageRecord {
  discord_message_id: string;
  channel_id: string;
  character_id: string;
  created_at: string;
}

export type ActivityLogLevel = 'info' | 'warn' | 'error';

export type ActivityLogSource =
  | 'gateway'
  | 'interaction'
  | 'tokenharbor'
  | 'webhook'
  | 'system';

export interface ActivityLogEntry {
  id: string;
  level: ActivityLogLevel;
  source: ActivityLogSource;
  title: string;
  detail: string;
  channel_id: string | null;
  character_name: string | null;
  latency_ms: number | null;
  created_at: string;
}

export interface DebateTurn {
  round: number;
  speaker: 'A' | 'B';
  character_id: string;
  character_name: string;
  avatar_url: string | null;
  content: string;
  latency_ms: number;
  total_tokens: number;
  created_at: string;
}

export interface DebateResult {
  id: string;
  topic: string;
  rounds: number;
  characterA: Character;
  characterB: Character;
  turns: DebateTurn[];
  totalLatencyMs: number;
  totalTokens: number;
  halted?: boolean;
  haltedBy?: string | null;
  pausedForContinuation?: boolean;
  nextRound?: number;
  nextSpeaker?: 'A' | 'B';
}

export interface DebateCheckpoint {
  debateId: string;
  characterAId: string;
  characterBId: string;
  topic: string;
  totalRounds: number;
  scopeKey: string;
  channelId: string | null;
  guildId?: string;
  stanceA?: string;
  stanceB?: string;
  nextRound: number;
  nextSpeaker: 'A' | 'B';
  recentTurns: DebateTurn[];
  totalTokens: number;
  turnsCompleted: number;
  startedAtMs: number;
  updatedAt: string;
}

export interface AppSettings {
  debateMaxRounds: number;
  debateDefaultRounds: number;
  debateMinTurnWords: number;
  debateDelayMs: number;
  aiProvider: LlmProvider;
  tokenHarborBaseUrl: string;
  tokenHarborModel: string;
  electronHubBaseUrl: string;
  electronHubModel: string;
  aiTemperature: number;
  aiTimeoutMs: number;
  memoryMaxWorkingMessages: number;
  memoryMaxWorkingTokens: number;
  memoryMaxSummaryTokens: number;
  memoryMaxStoredFacts: number;
  memoryMaxInjectedFacts: number;
  memoryMaxFactsTokens: number;
  memoryMaxTotalInputTokens: number;
  memoryConsolidationThreshold: number;
  defaultGuildId: string;
  discordTestChannelId: string;
  publicAppUrl: string;
  allowPlainMentionInDiscord: boolean;
  quoteSlashTalkPrompt: boolean;
  updated_at?: string;
}

export interface DebateSessionState {
  id: string;
  scope_key: string;
  channel_id: string | null;
  character_a_name: string;
  character_b_name: string;
  topic: string;
  status: 'running' | 'halted' | 'completed';
  halt_requested: boolean;
  halted_by: string | null;
  current_round: number;
  turns_completed?: number;
  total_rounds: number;
  started_at: string;
  updated_at: string;
}
