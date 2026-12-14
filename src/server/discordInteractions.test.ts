import test from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import {
  extractModalValues,
  handleDiscordInteraction,
  type DiscordInteractionPayload,
} from './discordInteractions';
import { DISCORD_INTERACTION_TYPE, DISCORD_RESPONSE_TYPE } from '../core/discordCrypto';
import { deleteCharacter, listCharacters } from './db';

test('extractModalValues parses Type 18 Label components including FileUpload, StringSelect, and RadioGroup', () => {
  const values = extractModalValues(
    [
      {
        type: 18,
        component: { type: 19, custom_id: 'avatar_upload', values: ['att_1'] },
      },
      {
        type: 18,
        component: { type: 4, custom_id: 'character_name', value: 'Nova' },
      },
      {
        type: 18,
        component: { type: 3, custom_id: 'gender', values: ['Female'] },
      },
      {
        type: 18,
        component: { type: 21, custom_id: 'nsfw_content', value: 'no' },
      },
    ],
    { att_1: { id: 'att_1', url: 'https://cdn.discordapp.com/attachments/1/2/avatar.png' } }
  );

  assert.equal(
    values.avatar_upload,
    'https://cdn.discordapp.com/attachments/1/2/avatar.png'
  );
  assert.equal(values.character_name, 'Nova');
  assert.equal(values.gender, 'Female');
  assert.equal(values.nsfw_content, 'no');
});

test('Discord 2-page character creation flow persists draft, opens page 2, and spawns character', async () => {
  // 1. /character create -> Modal Page 1
  const createCmd: DiscordInteractionPayload = {
    id: 'int-1',
    type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
    token: 'tok-1',
    guild_id: 'guild-test',
    channel_id: 'chan-test',
    member: { user: { id: 'user-99', username: 'husSON' } },
    data: { name: 'character', options: [{ name: 'create', type: 1 }] },
  };
  const modal1 = await handleDiscordInteraction(createCmd);
  assert.equal(modal1.type, DISCORD_RESPONSE_TYPE.MODAL);
  assert.equal((modal1.data as { custom_id: string }).custom_id, 'char_create_page1');

  // 2. Submit Page 1 -> Ephemeral message with Continue setup button
  const page1Submit: DiscordInteractionPayload = {
    id: 'int-2',
    type: DISCORD_INTERACTION_TYPE.MODAL_SUBMIT,
    token: 'tok-2',
    guild_id: 'guild-test',
    channel_id: 'chan-test',
    member: { user: { id: 'user-99', username: 'husSON' } },
    data: {
      custom_id: 'char_create_page1',
      components: [
        { type: 18, component: { type: 4, custom_id: 'character_name', value: 'TestBotChar' } },
        { type: 18, component: { type: 4, custom_id: 'personality_traits', value: 'witty, bold' } },
        { type: 18, component: { type: 3, custom_id: 'gender', values: ['Non-binary'] } },
        { type: 18, component: { type: 4, custom_id: 'appearance', value: 'Neon visor and dark trench' } },
      ],
    },
  };
  const savedReply = await handleDiscordInteraction(page1Submit);
  const savedData = savedReply.data as {
    content: string;
    components: Array<{ components: Array<{ custom_id: string }> }>;
  };
  assert.equal(savedData.content, 'Page 1 saved. Click continue to finish character creation.');
  const continueId = savedData.components[0].components[0].custom_id;
  assert.ok(continueId.startsWith('char_continue:'));

  // 3. Click Continue setup -> Modal Page 2
  const continueClick: DiscordInteractionPayload = {
    id: 'int-3',
    type: DISCORD_INTERACTION_TYPE.MESSAGE_COMPONENT,
    token: 'tok-3',
    guild_id: 'guild-test',
    channel_id: 'chan-test',
    member: { user: { id: 'user-99', username: 'husSON' } },
    data: { custom_id: continueId },
  };
  const modal2 = await handleDiscordInteraction(continueClick);
  assert.equal(modal2.type, DISCORD_RESPONSE_TYPE.MODAL);
  const page2CustomId = (modal2.data as { custom_id: string }).custom_id;

  // 4. Submit Page 2 -> Character created & greeting returned
  const page2Submit: DiscordInteractionPayload = {
    id: 'int-4',
    type: DISCORD_INTERACTION_TYPE.MODAL_SUBMIT,
    token: 'tok-4',
    guild_id: 'guild-test',
    channel_id: 'chan-test',
    member: { user: { id: 'user-99', username: 'husSON' } },
    data: {
      custom_id: page2CustomId,
      components: [
        { type: 18, component: { type: 4, custom_id: 'backstory', value: 'Guardian of the relay core.' } },
        { type: 18, component: { type: 3, custom_id: 'answer_length', values: ['short'] } },
        { type: 18, component: { type: 21, custom_id: 'nsfw_content', value: 'no' } },
      ],
    },
  };
  const finalResp = await handleDiscordInteraction(page2Submit);
  assert.match((finalResp.data as { content: string }).content, /TestBotChar/);

  const chars = await listCharacters('guild-test');
  const found = chars.find((c) => c.name === 'TestBotChar');
  assert.ok(found);
  assert.equal(found.answer_length, 'short');
  assert.equal(found.nsfw_enabled, false);

  // Clean up test character
  if (found) await deleteCharacter(found.id);
});
