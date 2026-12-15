import type {
  AnswerLength,
  ChatCompletionMessage,
  FactCategory,
  MemoryMessage,
} from '../core/types.js';
import { ANSWER_LENGTH_TOKEN_CAPS } from '../core/characterPrompt.js';
import {
  clampTextToTokens,
  compactSummaryFallback,
  DEFAULT_MEMORY_CONFIG,
} from '../core/memoryEngine.js';
import { getAppSettings } from './db.js';

const DEFAULT_BASE_URL = 'https://tokenharbor.ai/v1';
const DEFAULT_MODEL = 'deepseek-v4.1-flash:free';

export interface TokenHarborConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export function getTokenHarborConfig(): TokenHarborConfig {
  return {
    apiKey: (process.env.TOKENHARBOR_API_KEY || '').trim(),
    baseUrl: (process.env.TOKENHARBOR_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    model: (process.env.TOKENHARBOR_MODEL || DEFAULT_MODEL).trim(),
  };
}

export async function getEffectiveTokenHarborConfig(): Promise<
  TokenHarborConfig & { temperature: number; timeoutMs: number }
> {
  const envCfg = getTokenHarborConfig();
  const settings = await getAppSettings();
  return {
    apiKey: envCfg.apiKey,
    baseUrl: (settings.tokenHarborBaseUrl || envCfg.baseUrl).replace(/\/+$/, ''),
    model: settings.tokenHarborModel || envCfg.model,
    temperature: settings.aiTemperature,
    timeoutMs: settings.aiTimeoutMs,
  };
}

export interface TokenHarborCompletionResult {
  content: string;
  model: string;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  latencyMs: number;
}

export async function callTokenHarborChat(params: {
  messages: ChatCompletionMessage[];
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}): Promise<TokenHarborCompletionResult> {
  const cfg = await getEffectiveTokenHarborConfig();
  if (!cfg.apiKey) {
    throw new Error(
      'TOKENHARBOR_API_KEY is not configured. Add it to your server environment variables.'
    );
  }

  const startedAt = Date.now();
  const maxRetries = 2;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? cfg.timeoutMs);

    try {
      const response = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: cfg.model,
          messages: params.messages,
          max_tokens: params.maxTokens ?? 260,
          temperature: params.temperature ?? 0.82,
        }),
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (response.status === 429 || response.status >= 500) {
        const errBody = await response.text();
        lastError = new Error(
          `TokenHarbor HTTP ${response.status}: ${errBody.slice(0, 180)}`
        );
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
          continue;
        }
        throw lastError;
      }

      if (!response.ok) {
        const errBody = await response.text();
        throw new Error(
          `TokenHarbor API error (${response.status}): ${errBody.slice(0, 240)}`
        );
      }

      const data = (await response.json()) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      const content = data.choices?.[0]?.message?.content?.trim();
      if (!content) {
        throw new Error('TokenHarbor returned an empty completion.');
      }

      return {
        content,
        model: data.model || cfg.model,
        usage: {
          prompt_tokens: data.usage?.prompt_tokens ?? 0,
          completion_tokens: data.usage?.completion_tokens ?? 0,
          total_tokens: data.usage?.total_tokens ?? 0,
        },
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      clearTimeout(timer);
      lastError = err as Error;
      if (attempt < maxRetries && (lastError.name === 'AbortError' || /fetch/i.test(lastError.message))) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error('TokenHarbor request failed.');
}

export async function generateCharacterReply(
  messages: ChatCompletionMessage[],
  answerLength: AnswerLength
): Promise<TokenHarborCompletionResult> {
  const cfg = await getEffectiveTokenHarborConfig();
  const maxTokens = ANSWER_LENGTH_TOKEN_CAPS[answerLength] ?? 160;
  return callTokenHarborChat({
    messages,
    maxTokens,
    temperature: cfg.temperature,
    timeoutMs: cfg.timeoutMs,
  });
}

/**
 * Tier 2 LLM Memory Consolidator: compresses evicted turns into the rolling summary
 * while strictly guaranteeing <= maxSummaryTokens. Falls back deterministically on error.
 */
export async function consolidateMemoryWithLLM(params: {
  existingSummary: string;
  evictedMessages: MemoryMessage[];
  characterName: string;
  maxSummaryTokens?: number;
}): Promise<string> {
  const cap = params.maxSummaryTokens ?? DEFAULT_MEMORY_CONFIG.maxSummaryTokens;
  if (params.evictedMessages.length === 0) {
    return clampTextToTokens(params.existingSummary, cap);
  }

  const cfg = getTokenHarborConfig();
  if (!cfg.apiKey) {
    return compactSummaryFallback(params.existingSummary, params.evictedMessages, cap);
  }

  const transcript = params.evictedMessages
    .map((m) => `${m.author_name}: ${m.content}`)
    .join('\n');

  try {
    const res = await callTokenHarborChat({
      messages: [
        {
          role: 'system',
          content:
            `You are a memory compression engine for the Discord character "${params.characterName}". ` +
            `Merge the existing episodic summary with the newly evicted turns into a single compact, third-person factual recap (under 240 words). ` +
            `Preserve names, relationships, promises, and key events. Output plain prose only.`,
        },
        {
          role: 'user',
          content:
            `Existing Summary:\n${params.existingSummary || '(none)'}\n\n` +
            `Evicted Turns:\n${transcript}`,
        },
      ],
      maxTokens: 320,
      temperature: 0.2,
      timeoutMs: 8_000,
    });

    return clampTextToTokens(res.content, cap);
  } catch {
    return compactSummaryFallback(params.existingSummary, params.evictedMessages, cap);
  }
}

const VALID_CATEGORIES = new Set<FactCategory>([
  'user_trait',
  'relationship',
  'event',
  'preference',
  'lore',
  'general',
]);

/**
 * Tier 3 Fact Extractor: pulls 0-2 durable long-term facts from the latest exchange.
 */
export async function extractDurableFactsWithLLM(params: {
  userMessage: string;
  assistantReply: string;
  authorName: string;
  characterName: string;
}): Promise<Array<{ fact_text: string; category: FactCategory; importance: number }>> {
  const cfg = getTokenHarborConfig();
  if (!cfg.apiKey) return [];

  // Skip trivial greetings like "hi", "ok", "lol" to save tokens
  if (params.userMessage.trim().length < 14) return [];

  try {
    const res = await callTokenHarborChat({
      messages: [
        {
          role: 'system',
          content:
            `Extract 0 to 2 durable long-term facts worth remembering across future sessions between "${params.authorName}" and "${params.characterName}". ` +
            `Only extract concrete user details, preferences, relationships, promises, or plot milestones (skip small talk). ` +
            `Return ONLY a JSON array of objects: [{"fact_text":"...","category":"user_trait|relationship|event|preference|lore|general","importance":1-10}]. ` +
            `If nothing durable happened, return [].`,
        },
        {
          role: 'user',
          content: `${params.authorName}: ${params.userMessage}\n${params.characterName}: ${params.assistantReply}`,
        },
      ],
      maxTokens: 180,
      temperature: 0.1,
      timeoutMs: 7_000,
    });

    const jsonMatch = res.content.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return [];
    const parsed = JSON.parse(jsonMatch[0]) as Array<{
      fact_text?: unknown;
      category?: unknown;
      importance?: unknown;
    }>;
    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter((item) => typeof item?.fact_text === 'string' && item.fact_text.trim().length >= 8)
      .slice(0, 2)
      .map((item) => ({
        fact_text: String(item.fact_text).trim(),
        category: VALID_CATEGORIES.has(item.category as FactCategory)
          ? (item.category as FactCategory)
          : 'general',
        importance:
          typeof item.importance === 'number'
            ? Math.max(1, Math.min(10, Math.round(item.importance)))
            : 5,
      }));
  } catch {
    return [];
  }
}

export async function testTokenHarborConnection(): Promise<{
  ok: boolean;
  model: string;
  baseUrl: string;
  reply?: string;
  latencyMs?: number;
  error?: string;
}> {
  const cfg = await getEffectiveTokenHarborConfig();
  if (!cfg.apiKey) {
    return {
      ok: false,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      error: 'TOKENHARBOR_API_KEY is not set in server environment variables.',
    };
  }

  try {
    const res = await callTokenHarborChat({
      messages: [{ role: 'user', content: 'Reply with exactly: Harbor Online' }],
      maxTokens: 16,
      temperature: 0,
      timeoutMs: 10_000,
    });
    return {
      ok: true,
      model: res.model,
      baseUrl: cfg.baseUrl,
      reply: res.content,
      latencyMs: res.latencyMs,
    };
  } catch (err) {
    return {
      ok: false,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      error: (err as Error).message,
    };
  }
}
