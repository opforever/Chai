import test from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import {
  buildCharacterSystemPrompt,
  enforceWordLimit,
  resolveCharacterFromMessage,
} from './characterPrompt';
import { verifyDiscordSignature } from './discordCrypto';
import type { Character } from './types';

function makeChar(overrides: Partial<Character> = {}): Character {
  return {
    id: 'c-1',
    creator_user_id: 'u-1',
    creator_username: 'husSON',
    guild_id: 'g-1',
    name: 'Atlas',
    avatar_url: null,
    personality_traits: ['witty', 'protective'],
    gender: 'Male',
    appearance: 'Silver coat and amber glasses',
    backstory: 'Archivist of the sunken library',
    answer_length: 'short',
    nsfw_enabled: false,
    speaking_style: '',
    example_dialogue: '',
    custom_instructions: '',
    discord_role_id: '999888777',
    is_public: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

test('enforceWordLimit trims responses cleanly at sentence or word boundary', () => {
  const longText = Array.from({ length: 45 }, (_, i) => `word${i}`).join(' ');
  const shortReply = enforceWordLimit(longText, 'short');
  assert.ok(shortReply.split(/\s+/).length <= 21);
});

test('resolveCharacterFromMessage matches direct reply, role mention, @name, and bot mention', () => {
  const atlas = makeChar();
  const luna = makeChar({ id: 'c-2', name: 'Luna Snow', discord_role_id: '111222333' });
  const list = [atlas, luna];

  const byReply = resolveCharacterFromMessage({
    content: 'hi there',
    characters: list,
    repliedCharacterId: 'c-2',
  });
  assert.equal(byReply?.character.id, 'c-2');
  assert.equal(byReply?.matchType, 'reply');

  const byRole = resolveCharacterFromMessage({
    content: '<@&999888777> what is the plan?',
    characters: list,
  });
  assert.equal(byRole?.character.id, 'c-1');
  assert.equal(byRole?.matchType, 'role_mention');
  assert.equal(byRole?.cleanedContent, 'what is the plan?');

  const byName = resolveCharacterFromMessage({
    content: 'hey @Luna Snow tell me a secret',
    characters: list,
  });
  assert.equal(byName?.character.id, 'c-2');
  assert.equal(byName?.matchType, 'name_mention');
  assert.equal(byName?.cleanedContent, 'hey tell me a secret');

  const byBot = resolveCharacterFromMessage({
    content: '<@555000> status report',
    characters: list,
    activeChannelCharacterId: 'c-1',
    botUserId: '555000',
  });
  assert.equal(byBot?.character.id, 'c-1');
  assert.equal(byBot?.matchType, 'bot_mention');

  const explicitOverridesReply = resolveCharacterFromMessage({
    content: '@Atlas back me up here',
    characters: list,
    repliedCharacterId: 'c-2',
  });
  assert.equal(explicitOverridesReply?.character.id, 'c-1');
  assert.equal(explicitOverridesReply?.matchType, 'name_mention');
});

test('buildCharacterSystemPrompt respects NSFW flag and word cap', () => {
  const sfwPrompt = buildCharacterSystemPrompt(makeChar({ nsfw_enabled: false }), 'husSON');
  assert.match(sfwPrompt, /AT MOST 20 words/);
  assert.match(sfwPrompt, /strictly SFW/);
});

test('verifyDiscordSignature validates genuine Ed25519 signature and rejects tampered body', () => {
  const keyPair = nacl.sign.keyPair();
  const publicKeyHex = Buffer.from(keyPair.publicKey).toString('hex');
  const timestamp = '1700000000';
  const rawBody = JSON.stringify({ type: 1 });
  const msg = Buffer.concat([Buffer.from(timestamp, 'utf8'), Buffer.from(rawBody, 'utf8')]);
  const sig = Buffer.from(nacl.sign.detached(new Uint8Array(msg), keyPair.secretKey)).toString('hex');

  assert.equal(
    verifyDiscordSignature({ rawBody, signatureHex: sig, timestamp, publicKeyHex }),
    true
  );
  assert.equal(
    verifyDiscordSignature({ rawBody: '{"type":2}', signatureHex: sig, timestamp, publicKeyHex }),
    false
  );
});
