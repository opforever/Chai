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

  // 5. Verify spawn greeting includes pure-Vercel Reply button + Continue setup link
  const spawnComponents = (finalResp.data as {
    components: Array<{ components: Array<{ label: string; custom_id?: string }> }>;
  }).components[0].components;
  assert.equal(spawnComponents[0].label, 'Reply');
  assert.equal(spawnComponents[0].custom_id, `char_reply:${found.id}`);
  assert.equal(spawnComponents[1].label, 'Continue setup');

  // 6. Click Reply button -> Opens Talk-to modal
  const replyBtnResp = await handleDiscordInteraction({
    id: 'int-5',
    type: DISCORD_INTERACTION_TYPE.MESSAGE_COMPONENT,
    token: 'tok-5',
    guild_id: 'guild-test',
    channel_id: 'chan-test',
    member: { user: { id: 'user-99', username: 'husSON' } },
    data: { custom_id: `char_reply:${found.id}` },
  });
  assert.equal(replyBtnResp.type, DISCORD_RESPONSE_TYPE.MODAL);
  assert.equal(
    (replyBtnResp.data as { custom_id: string }).custom_id,
    `char_reply_submit:${found.id}`
  );

  // 7. Submit Reply modal with scheduleBackground -> returns immediate Type 5 Deferred ACK
  const pending: Promise<void>[] = [];
  const deferredAck = await handleDiscordInteraction(
    {
      id: 'int-6',
      application_id: 'app-test',
      type: DISCORD_INTERACTION_TYPE.MODAL_SUBMIT,
      token: 'tok-6',
      guild_id: 'guild-test',
      channel_id: 'chan-test',
      member: { user: { id: 'user-99', username: 'husSON' } },
      data: {
        custom_id: `char_reply_submit:${found.id}`,
        components: [
          { type: 18, component: { type: 4, custom_id: 'reply_message', value: 'Hello!' } },
        ],
      },
    },
    { scheduleBackground: (task) => pending.push(task) }
  );
  assert.equal(deferredAck.type, DISCORD_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
  assert.equal(pending.length, 1);
  await Promise.allSettled(pending);

  // 8. Autocomplete returns matching characters
  const autoRes = await handleDiscordInteraction({
    id: 'int-7',
    type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE,
    token: 'tok-7',
    guild_id: 'guild-test',
    channel_id: 'chan-test',
    data: {
      name: 'talk',
      options: [{ name: 'character', type: 3, value: 'TestBot', focused: true }],
    },
  });
  assert.equal(autoRes.type, DISCORD_RESPONSE_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT);
  const autoChoices = (autoRes.data as { choices: Array<{ name: string; value: string }> }).choices;
  assert.ok(autoChoices.some((c) => c.value === 'TestBotChar'));

  // 9. /character info shows character details + Reply button
  const infoRes = await handleDiscordInteraction({
    id: 'int-8',
    type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
    token: 'tok-8',
    guild_id: 'guild-test',
    channel_id: 'chan-test',
    member: { user: { id: 'user-99', username: 'husSON' } },
    data: {
      name: 'character',
      options: [{ name: 'info', type: 1, options: [{ name: 'name', type: 3, value: 'TestBotChar' }] }],
    },
  });
  assert.equal(infoRes.type, DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE);
  assert.match((infoRes.data as { content: string }).content, /TestBotChar/);

  // 10. Message Context Menu ("Reply to Character") opens Talk-to modal for target character
  const ctxRes = await handleDiscordInteraction({
    id: 'int-9',
    type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
    token: 'tok-9',
    guild_id: 'guild-test',
    channel_id: 'chan-test',
    member: { user: { id: 'user-99', username: 'husSON' } },
    data: {
      name: 'Reply to Character',
      type: 3,
      target_id: 'msg-999',
      resolved: {
        messages: {
          'msg-999': {
            id: 'msg-999',
            content: 'Hello from TestBotChar',
            author: { id: 'wh-1', username: 'TestBotChar', bot: true },
          },
        },
      },
    },
  });
  assert.equal(ctxRes.type, DISCORD_RESPONSE_TYPE.MODAL);
  assert.equal(
    (ctxRes.data as { custom_id: string }).custom_id,
    `char_reply_submit:${found.id}`
  );

  // Clean up test character
  await deleteCharacter(found.id);
});
