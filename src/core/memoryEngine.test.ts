import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assemblePromptContext,
  compactSummaryFallback,
  DEFAULT_MEMORY_CONFIG,
  estimateTokens,
  evictExcessFacts,
  isNearDuplicateFact,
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

test('trimWorkingWindow returns empty kept window when working budget is too small', () => {
  const messages = [makeMsg(1, 'Hello there!')];
  const result = trimWorkingWindow(messages, {
    ...DEFAULT_MEMORY_CONFIG,
    maxWorkingTokens: 6,
  });
  assert.equal(result.kept.length, 0);
  assert.equal(result.evicted.length, 1);
  assert.equal(result.keptTokens, 0);
});

test('compactSummaryFallback strictly enforces maxSummaryTokens', () => {
  const evicted = Array.from({ length: 15 }, (_, i) =>
    makeMsg(i, `Detailed conversation point number ${i} about dragon lore and silver swords`)
  );
  const summary = compactSummaryFallback('Earlier: met at tavern.', evicted, 120);
  assert.ok(estimateTokens(summary) <= 120);
  assert.ok(summary.length > 0);
});

test('compactSummaryFallback preserves sentences from prose existingSummary instead of dropping it whole', () => {
  const proseSummary =
    'Oldest irrelevant intro sentence from the very beginning. ' +
    'Another very old filler sentence to drop first. ' +
    'Seraphina warned about the storm approaching from Sector 7. ' +
    'Kaelen shared the encrypted relay key at the orbital dockyard.';
  const evicted = [makeMsg(1, 'husSON: Let us launch the probe at dawn.')];
  const summary = compactSummaryFallback(proseSummary, evicted, 50);
  assert.ok(estimateTokens(summary) <= 50);
  assert.match(summary, /probe at dawn/);
  assert.match(summary, /orbital dockyard|encrypted relay key|Sector 7/);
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

test('isNearDuplicateFact catches exact, substring, and paraphrased high-overlap facts', () => {
  const existing = ['User prefers spicy miso ramen on rainy nights'];
  assert.equal(
    isNearDuplicateFact('User prefers spicy miso ramen on rainy nights', existing),
    true
  );
  assert.equal(
    isNearDuplicateFact('The user prefers spicy miso ramen on rainy nights!', existing),
    true
  );
  assert.equal(
    isNearDuplicateFact('User lives in Seattle and builds Discord bots', existing),
    false
  );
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
  const hugeSummary = 'Long backstory event '.repeat(900);
  const manyMessages = Array.from({ length: 50 }, (_, i) =>
    makeMsg(i, `Turn ${i}: ${'lore details and dialogue '.repeat(35)}`, i % 2 === 0 ? 'user' : 'assistant')
  );
  const manyFacts = Array.from({ length: 120 }, (_, i) =>
    makeFact(i, `Important persistent memory fact number ${i} about the guild`, 7)
  );

  const assembled = assemblePromptContext({
    systemPrompt: 'You are Luna. '.repeat(400),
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

test('assemblePromptContext never overflows even with a tight custom maxTotalInputTokens ceiling', () => {
  const tightConfig = {
    ...DEFAULT_MEMORY_CONFIG,
    maxTotalInputTokens: 600,
    maxSummaryTokens: 200,
    maxFactsTokens: 150,
    maxWorkingTokens: 400,
  };
  const assembled = assemblePromptContext({
    systemPrompt: 'You are Kaelen Voss. '.repeat(80),
    rollingSummary: 'Earlier mission details '.repeat(60),
    facts: [makeFact(1, 'User trusts Kaelen with the encrypted relay key', 9)],
    workingMessages: [makeMsg(1, 'This window message should drop or fit strictly inside budget.')],
    currentUserMessage: {
      authorName: 'husSON',
      content: 'Status report on the orbital relay please? '.repeat(12),
    },
    config: tightConfig,
  });

  assert.ok(
    assembled.budget.totalTokens <= tightConfig.maxTotalInputTokens,
    `Expected ${assembled.budget.totalTokens} <= ${tightConfig.maxTotalInputTokens}`
  );
});

test('assemblePromptContext preserves 100% of massive 30KB+ persona JSON backstories without truncating relationships', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { buildCharacterSystemPrompt } = await import('./characterPrompt');
  const personaJson = fs.readFileSync(path.resolve(process.cwd(), 'risha_persona.json'), 'utf8');

  const systemPrompt = buildCharacterSystemPrompt(
    {
      id: 'char-risha',
      creator_user_id: 'u-1',
      creator_username: 'husSON',
      guild_id: 'g-1',
      name: 'ℜ𝔦𝔰𝔥𝔞𝔴',
      avatar_url: null,
      personality_traits: ['quick-witted', 'protective'],
      gender: 'Female',
      appearance: 'Pakistani girl from Lahore living in Dubai.',
      backstory: personaJson,
      answer_length: 'short',
      nsfw_enabled: false,
      speaking_style: 'Lowercase, broh, Roman Urdu.',
      example_dialogue: '',
      custom_instructions: '',
      discord_role_id: null,
      is_public: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    'husSON (@opforever)'
  );

  // Verify both at the previous 16200 DB setting AND at the new 64000 default
  for (const ceiling of [16200, DEFAULT_MEMORY_CONFIG.maxTotalInputTokens]) {
    const assembled = assemblePromptContext({
      systemPrompt,
      rollingSummary: '',
      facts: [],
      workingMessages: [makeMsg(1, 'dyk whose husson')],
      currentUserMessage: { authorName: 'husSON (@opforever)', content: 'dyk whose husson' },
      config: { ...DEFAULT_MEMORY_CONFIG, maxTotalInputTokens: ceiling },
    });

    const sysContent = assembled.messages[0].content;
    assert.ok(sysContent.includes('husSON (opforever / Hussain)'), `Missing husSON lore at ceiling ${ceiling}`);
    assert.ok(sysContent.includes('few_shot_dialogue_examples'), `Missing end-of-JSON examples at ceiling ${ceiling}`);
    assert.ok(sysContent.includes('Current user talking to you: husSON (@opforever)'), `Missing speaker name at ceiling ${ceiling}`);
  }
});
