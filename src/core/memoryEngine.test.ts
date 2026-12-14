import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assemblePromptContext,
  compactSummaryFallback,
  DEFAULT_MEMORY_CONFIG,
  estimateTokens,
  evictExcessFacts,
  selectRelevantFacts,
  trimWorkingWindow,
} from './memoryEngine';
import type { MemoryFact, MemoryMessage } from './types';

function makeMsg(idx: number, content: string, role: 'user' | 'assistant' = 'user'): MemoryMessage {
  return {
    id: `m-${idx}`,
    character_id: 'char-1',
    scope_key: 'channel:100',
    role,
    author_id: role === 'user' ? 'u-1' : 'char-1',
    author_name: role === 'user' ? 'husSON' : 'Luna',
    content,
    token_count: estimateTokens(content),
    discord_message_id: null,
    reply_to_id: null,
    is_archived: false,
    created_at: new Date(1700000000000 + idx * 1000).toISOString(),
  };
}

function makeFact(idx: number, text: string, importance = 5): MemoryFact {
  return {
    id: `f-${idx}`,
    character_id: 'char-1',
    scope_key: 'channel:100',
    fact_text: text,
    category: 'general',
    importance,
    token_count: estimateTokens(text),
    access_count: 1,
    last_accessed_at: new Date(1700000000000 + idx * 1000).toISOString(),
    created_at: new Date(1700000000000 + idx * 1000).toISOString(),
  };
}

test('trimWorkingWindow never exceeds maxWorkingMessages or maxWorkingTokens', () => {
  const messages = Array.from({ length: 25 }, (_, i) =>
    makeMsg(i, `Message ${i}: ${'alpha beta gamma delta '.repeat(8)}`)
  );
  const config = {
    ...DEFAULT_MEMORY_CONFIG,
    maxWorkingMessages: 6,
    maxWorkingTokens: 320,
  };

  const result = trimWorkingWindow(messages, config);
  assert.ok(result.kept.length <= 6);
  assert.ok(result.keptTokens <= 320);
  assert.equal(result.kept.length + result.evicted.length, 25);
  assert.equal(result.kept[result.kept.length - 1].id, 'm-24');
});

test('compactSummaryFallback strictly enforces maxSummaryTokens', () => {
  const evicted = Array.from({ length: 15 }, (_, i) =>
    makeMsg(i, `Detailed conversation point number ${i} about dragon lore and silver swords`)
  );
  const summary = compactSummaryFallback('Earlier: met at tavern.', evicted, 120);
  assert.ok(estimateTokens(summary) <= 120);
  assert.ok(summary.length > 0);
});

test('selectRelevantFacts prioritizes overlapping query keywords and respects token cap', () => {
  const facts: MemoryFact[] = [
    makeFact(1, 'User loves spicy ramen and late night coding', 6),
    makeFact(2, 'User owns a mechanical keyboard with brown switches', 5),
    makeFact(3, 'Character promised to guard the northern dragon gate', 9),
    makeFact(4, 'Random unrelated trivia about sea cucumbers', 2),
  ];

  const selected = selectRelevantFacts(
    facts,
    'What did I say about ramen and coding?',
    { ...DEFAULT_MEMORY_CONFIG, maxInjectedFacts: 2, maxFactsTokens: 90 }
  );

  assert.ok(selected.length <= 2);
  assert.ok(selected.some((f) => f.id === 'f-1'));
});

test('evictExcessFacts bounds stored facts to maxStoredFacts', () => {
  const facts = Array.from({ length: 50 }, (_, i) =>
    makeFact(i, `Fact ${i}`, (i % 10) + 1)
  );
  const { kept, evictedIds } = evictExcessFacts(facts, 40);
  assert.equal(kept.length, 40);
  assert.equal(evictedIds.length, 10);
});

test('assemblePromptContext guarantees total input tokens <= maxTotalInputTokens even under heavy load', () => {
  const hugeSummary = 'Long backstory event '.repeat(300);
  const manyMessages = Array.from({ length: 30 }, (_, i) =>
    makeMsg(i, `Turn ${i}: ${'lore details and dialogue '.repeat(12)}`, i % 2 === 0 ? 'user' : 'assistant')
  );
  const manyFacts = Array.from({ length: 40 }, (_, i) =>
    makeFact(i, `Important persistent memory fact number ${i} about the guild`, 7)
  );

  const assembled = assemblePromptContext({
    systemPrompt: 'You are Luna. '.repeat(200),
    rollingSummary: hugeSummary,
    facts: manyFacts,
    workingMessages: manyMessages,
    currentUserMessage: {
      authorName: 'husSON',
      content: 'Remind me about the guild quest and our last promise!',
    },
    config: DEFAULT_MEMORY_CONFIG,
  });

  assert.ok(
    assembled.budget.totalTokens <= DEFAULT_MEMORY_CONFIG.maxTotalInputTokens,
    `Expected ${assembled.budget.totalTokens} <= ${DEFAULT_MEMORY_CONFIG.maxTotalInputTokens}`
  );
  assert.equal(assembled.budget.wasTrimmed, true);
  assert.equal(assembled.messages[0].role, 'system');
  assert.equal(assembled.messages[assembled.messages.length - 1].role, 'user');
});
