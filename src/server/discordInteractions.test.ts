import test from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import {
  extractModalValues,
  handleDiscordInteraction,
  signDebateContinuation,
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

  // 5. Verify spawn greeting includes Continue setup link without a per-message Reply button
  const spawnComponents = (finalResp.data as {
    components: Array<{ components: Array<{ label: string; custom_id?: string }> }>;
  }).components[0].components;
  assert.equal(spawnComponents.length, 1);
  assert.equal(spawnComponents[0].label, 'Continue setup');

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

test('resolveDiscordAvatarUrl includes cache-busting version query parameter when avatarVersion changes', async () => {
  const { resolveDiscordAvatarUrl } = await import('./discordRest');
  const origAppUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://chai-eight-psi.vercel.app';
  try {
    const v1 = resolveDiscordAvatarUrl(
      'char-1',
      'data:image/png;base64,iVBORw0KGgo=',
      '2026-12-15T01:00:00.000Z'
    );
    const v2 = resolveDiscordAvatarUrl(
      'char-1',
      'data:image/png;base64,iVBORw0KGgo=',
      '2026-12-15T02:00:00.000Z'
    );
    assert.equal(
      v1,
      'https://chai-eight-psi.vercel.app/api/characters/char-1/avatar?v=2026-12-15T01%3A00%3A00.000Z'
    );
    assert.notEqual(v1, v2);
  } finally {
    if (origAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = origAppUrl;
  }
});

test('Web API creates, updates, syncs, and deletes Discord @Role and serves updated avatar without stale cache', async () => {
  const http = await import('node:http');
  const { createApiApp } = await import('./app');
  const { issueSessionToken } = await import('./auth');

  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origAppUrl = process.env.APP_URL;
  const origFetch = globalThis.fetch;

  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
  process.env.APP_URL = 'https://chai-eight-psi.vercel.app';

  const discordCalls: Array<{ method: string; url: string; body?: string }> = [];
  (globalThis as unknown as { fetch: unknown }).fetch = async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    const u = String(url);
    const method = init?.method || 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    discordCalls.push({ method, url: u, body });

    if (u.endsWith('/users/@me/guilds')) {
      return new Response(
        JSON.stringify([{ id: 'guild-web-1', name: 'Chai Server', icon: null }]),
        { status: 200 }
      );
    }
    if (u.endsWith('/guilds/guild-web-1/roles') && method === 'POST') {
      return new Response(JSON.stringify({ id: 'role-web-123' }), { status: 200 });
    }
    if (u.endsWith('/guilds/guild-web-1/roles/role-web-123') && (method === 'PATCH' || method === 'DELETE')) {
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const { token } = issueSessionToken();

  try {
    // 1. Fetch Discord guilds
    const guildsRes = await origFetch(`${baseUrl}/api/discord/guilds`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const guildsJson = (await guildsRes.json()) as {
      guilds: Array<{ id: string }>;
      defaultGuildId: string;
    };
    assert.equal(guildsJson.defaultGuildId, 'guild-web-1');

    // 2. Create character from web -> auto-creates Discord role
    const png1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const createRes = await origFetch(`${baseUrl}/api/characters`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'WebHero',
        avatar_url: png1,
        personality_traits: ['brave', 'kind'],
        gender: 'Female',
        appearance: 'Silver cloak',
        backstory: 'Born in the web studio.',
        answer_length: 'short',
        guild_id: 'guild-web-1',
      }),
    });
    assert.equal(createRes.status, 201);
    const createdJson = (await createRes.json()) as {
      character: { id: string; discord_role_id: string | null; guild_id: string | null };
    };
    assert.equal(createdJson.character.discord_role_id, 'role-web-123');
    assert.equal(createdJson.character.guild_id, 'guild-web-1');

    // 3. Edit name & pic -> renames Discord role + updates avatar bytes & cache header
    const png2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const patchRes = await origFetch(`${baseUrl}/api/characters/${createdJson.character.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'WebHeroV2',
        avatar_url: png2,
      }),
    });
    assert.equal(patchRes.status, 200);
    assert.ok(
      discordCalls.some(
        (c) =>
          c.method === 'PATCH' &&
          c.url.endsWith('/guilds/guild-web-1/roles/role-web-123') &&
          c.body?.includes('WebHeroV2')
      )
    );

    const avatarVersionedRes = await origFetch(
      `${baseUrl}/api/characters/${createdJson.character.id}/avatar?v=test2`
    );
    assert.equal(avatarVersionedRes.status, 200);
    assert.match(avatarVersionedRes.headers.get('cache-control') || '', /immutable/);
    const unversionedRes = await origFetch(
      `${baseUrl}/api/characters/${createdJson.character.id}/avatar`
    );
    assert.match(unversionedRes.headers.get('cache-control') || '', /no-cache/);

    // 4. Delete character -> deletes Discord role too
    const delRes = await origFetch(`${baseUrl}/api/characters/${createdJson.character.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.status, 200);
    assert.ok(
      discordCalls.some(
        (c) => c.method === 'DELETE' && c.url.endsWith('/guilds/guild-web-1/roles/role-web-123')
      )
    );
  } finally {
    server.close();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
    if (origAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = origAppUrl;
  }
});

test('/character summon auto-creates mentionable Discord role for legacy web characters without one', async () => {
  const { createCharacter, getCharacter } = await import('./db');
  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origFetch = globalThis.fetch;
  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';

  const webChar = await createCharacter({
    name: 'LegacyWebChar',
    personality_traits: ['curious'],
    gender: 'Other',
    appearance: 'Lantern cloak',
    backstory: 'Created before role sync.',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: null,
    discord_role_id: null,
  });

  (globalThis as unknown as { fetch: unknown }).fetch = async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    const u = String(url);
    const method = init?.method || 'GET';
    if (u.endsWith('/guilds/guild-summon-1/roles') && method === 'POST') {
      return new Response(JSON.stringify({ id: 'role-summon-999' }), { status: 200 });
    }
    if (u.endsWith('/channels/chan-summon-1/webhooks') && method === 'GET') {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.endsWith('/channels/chan-summon-1/webhooks') && method === 'POST') {
      return new Response(JSON.stringify({ id: 'wh-1', token: 'wh-tok-1' }), { status: 200 });
    }
    if (u.includes('/webhooks/wh-1/wh-tok-1')) {
      return new Response(JSON.stringify({ id: 'wh-msg-1' }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    const summonRes = await handleDiscordInteraction({
      id: 'int-summon-1',
      type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
      token: 'tok-summon',
      guild_id: 'guild-summon-1',
      channel_id: 'chan-summon-1',
      member: { user: { id: 'u1', username: 'husSON' } },
      data: {
        name: 'character',
        options: [
          {
            name: 'summon',
            type: 1,
            options: [{ name: 'name', type: 3, value: 'LegacyWebChar' }],
          },
        ],
      },
    });
    assert.match((summonRes.data as { content: string }).content, /<@&role-summon-999>/);
    const refreshed = await getCharacter(webChar.id);
    assert.equal(refreshed?.discord_role_id, 'role-summon-999');
  } finally {
    await deleteCharacter(webChar.id);
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
  }
});

test('Activity logs endpoints and gateway-probe log disconnects and TokenHarbor failures clearly', async () => {
  const http = await import('node:http');
  const { createApiApp } = await import('./app');
  const { issueSessionToken } = await import('./auth');
  const { clearActivityLogs, createCharacter, deleteCharacter, listActivityLogs } = await import('./db');
  const { handleDiscordMessageEvent } = await import('./discordMessageHandler');

  await clearActivityLogs();

  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origThKey = process.env.TOKENHARBOR_API_KEY;
  const origFetch = globalThis.fetch;

  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
  process.env.TOKENHARBOR_API_KEY = 'test-th-key';

  const char = await createCharacter({
    name: 'KaelenProbe',
    personality_traits: ['alert'],
    gender: 'Male',
    appearance: 'Flight jacket',
    backstory: 'Telemetry specialist.',
    answer_length: 'short',
    nsfw_enabled: false,
  });

  const postedDiscordBodies: string[] = [];
  (globalThis as unknown as { fetch: unknown }).fetch = async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    const u = String(url);
    if (u.startsWith('https://harborcord-gateway.example.workers.dev')) {
      return new Response(
        JSON.stringify({
          ok: false,
          connected: false,
          botTag: 'Chai AI',
          eventsForwarded: 2,
          lastError: 'WebSocket closed (4000)',
          lastHint: 'Stale socket closed during reconnect.',
          lastRelayError: null,
        }),
        { status: 200 }
      );
    }
    if (u.includes('/chat/completions')) {
      return new Response('Rate limit exceeded', { status: 429 });
    }
    if (u.includes('/channels/ch-err-1/messages')) {
      postedDiscordBodies.push(String(init?.body || ''));
      return new Response(JSON.stringify({ id: 'err-notice-1' }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const { token } = issueSessionToken();

  try {
    // 1. Gateway probe records disconnected warning/error into activity logs
    const probeRes = await origFetch(`${baseUrl}/api/discord/gateway-probe`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        gatewayUrl: 'https://harborcord-gateway.example.workers.dev',
        action: 'status',
      }),
    });
    assert.equal(probeRes.status, 200);
    const probeJson = (await probeRes.json()) as {
      ok: boolean;
      status: { connected: boolean; lastError: string };
    };
    assert.equal(probeJson.ok, true);
    assert.equal(probeJson.status.connected, false);

    // 2. handleDiscordMessageEvent on TokenHarbor 429 logs error & replies visibly in Discord
    await assert.rejects(() =>
      handleDiscordMessageEvent({
        id: 'msg-err-test-1',
        channel_id: 'ch-err-1',
        guild_id: 'g-err-1',
        content: '@KaelenProbe status check',
        author: { id: 'u1', username: 'husSON', bot: false },
      })
    );
    assert.ok(
      postedDiscordBodies.some((b) => b.includes("KaelenProbe couldn't reply right now"))
    );

    // 3. GET /api/logs returns both logged incidents
    const logsRes = await origFetch(`${baseUrl}/api/logs`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(logsRes.status, 200);
    const logsJson = (await logsRes.json()) as {
      logs: Array<{ source: string; level: string; title: string }>;
    };
    assert.ok(logsJson.logs.some((l) => l.source === 'gateway' && l.level === 'error'));
    assert.ok(logsJson.logs.some((l) => l.source === 'tokenharbor' && l.level === 'error'));

    // 4. DELETE /api/logs clears logs
    const delRes = await origFetch(`${baseUrl}/api/logs`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal((await listActivityLogs()).length, 0);
  } finally {
    server.close();
    await deleteCharacter(char.id);
    await clearActivityLogs();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
    if (origThKey === undefined) delete process.env.TOKENHARBOR_API_KEY;
    else process.env.TOKENHARBOR_API_KEY = origThKey;
  }
});

test('handleDiscordMessageEvent ignores human-to-human replies without logging warnings and deduplicates repeat events', async () => {
  const { clearActivityLogs, createCharacter, deleteCharacter, listActivityLogs } = await import('./db');
  const { handleDiscordMessageEvent } = await import('./discordMessageHandler');

  await clearActivityLogs();

  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origThKey = process.env.TOKENHARBOR_API_KEY;
  const origAppId = process.env.DISCORD_APPLICATION_ID;
  const origFetch = globalThis.fetch;

  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
  process.env.TOKENHARBOR_API_KEY = 'test-th-key';
  process.env.DISCORD_APPLICATION_ID = 'bot-app-999';

  const char = await createCharacter({
    name: 'WhisperGuard',
    personality_traits: ['calm'],
    gender: 'Female',
    appearance: 'Blue scarf',
    backstory: 'Signal watcher.',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: 'g-noise-1',
  });

  let llmCalls = 0;
  let webhookCalls = 0;
  (globalThis as unknown as { fetch: unknown }).fetch = async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    const u = String(url);
    if (u.includes('/chat/completions')) {
      llmCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Loud and clear, husSON.' } }],
          usage: { total_tokens: 18 },
        }),
        { status: 200 }
      );
    }
    if (u.endsWith('/channels/ch-noise-1/webhooks')) {
      if ((init?.method || 'GET') === 'POST') {
        return new Response(JSON.stringify({ id: 'wh-n1', token: 'tok-n1' }), { status: 200 });
      }
      return new Response(JSON.stringify([{ id: 'wh-n1', token: 'tok-n1', name: 'HarborCord Personas' }]), {
        status: 200,
      });
    }
    if (u.includes('/webhooks/wh-n1/tok-n1')) {
      webhookCalls += 1;
      return new Response(JSON.stringify({ id: 'wh-msg-n1' }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    // 1. Human replying to another human (not a bot/webhook) with plain text -> ignored cleanly, zero warn logs
    const humanReplyResult = await handleDiscordMessageEvent({
      id: 'msg-human-reply-1',
      channel_id: 'ch-noise-1',
      guild_id: 'g-noise-1',
      content: 'Nga',
      author: { id: 'human-1', username: 'husSON', bot: false },
      referenced_message: {
        id: 'msg-human-orig',
        content: 'hey',
        author: { id: 'human-2', username: 'Friend', bot: false },
      },
    });
    assert.equal(humanReplyResult.handled, false);
    assert.equal(llmCalls, 0);
    assert.equal((await listActivityLogs()).length, 0);

    // 2. Duplicate @WhisperGuard message event -> handled once, second call deduplicated
    const first = await handleDiscordMessageEvent({
      id: 'msg-dedupe-1',
      channel_id: 'ch-noise-1',
      guild_id: 'g-noise-1',
      content: '@WhisperGuard ping',
      author: { id: 'human-1', username: 'husSON', bot: false },
    });
    assert.equal(first.handled, true);
    assert.equal(webhookCalls, 1);

    const second = await handleDiscordMessageEvent({
      id: 'msg-dedupe-1',
      channel_id: 'ch-noise-1',
      guild_id: 'g-noise-1',
      content: '@WhisperGuard ping',
      author: { id: 'human-1', username: 'husSON', bot: false },
    });
    assert.equal(second.handled, false);
    assert.match(second.reason || '', /Duplicate/i);
    assert.equal(webhookCalls, 1);
  } finally {
    await deleteCharacter(char.id);
    await clearActivityLogs();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
    if (origThKey === undefined) delete process.env.TOKENHARBOR_API_KEY;
    else process.env.TOKENHARBOR_API_KEY = origThKey;
    if (origAppId === undefined) delete process.env.DISCORD_APPLICATION_ID;
    else process.env.DISCORD_APPLICATION_ID = origAppId;
  }
});

test('/debate slash command and Web API endpoints run two-character debates without Reply buttons', async () => {
  const http = await import('node:http');
  const { createApiApp } = await import('./app');
  const { issueSessionToken } = await import('./auth');
  const { clearActivityLogs, createCharacter, deleteCharacter } = await import('./db');

  await clearActivityLogs();

  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origThKey = process.env.TOKENHARBOR_API_KEY;
  const origFetch = globalThis.fetch;

  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
  process.env.TOKENHARBOR_API_KEY = 'test-th-key';

  const charA = await createCharacter({
    name: 'DebaterAlpha',
    personality_traits: ['analytical', 'firm'],
    gender: 'Male',
    appearance: 'Silver monocle',
    backstory: 'Believes strict order prevents chaos.',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: 'g-debate-1',
  });
  const charB = await createCharacter({
    name: 'DebaterBeta',
    personality_traits: ['rebellious', 'sharp'],
    gender: 'Female',
    appearance: 'Crimson jacket',
    backstory: 'Defends radical freedom over rigid rules.',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: 'g-debate-1',
  });

  const webhookPayloads: Array<Record<string, unknown>> = [];
  const botChannelPosts: Array<Record<string, unknown>> = [];
  let turnSeq = 0;

  (globalThis as unknown as { fetch: unknown }).fetch = async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    const u = String(url);
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    if (u.includes('/chat/completions')) {
      turnSeq += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `Debate point #${turnSeq} from the arena.` } }],
          usage: { total_tokens: 42 },
        }),
        { status: 200 }
      );
    }
    if (u.endsWith('/channels/ch-debate-1/webhooks')) {
      if ((init?.method || 'GET') === 'POST') {
        return new Response(JSON.stringify({ id: 'wh-deb-1', token: 'tok-deb-1' }), { status: 200 });
      }
      return new Response(
        JSON.stringify([{ id: 'wh-deb-1', token: 'tok-deb-1', name: 'HarborCord Personas' }]),
        { status: 200 }
      );
    }
    if (u.includes('/webhooks/wh-deb-1/tok-deb-1')) {
      webhookPayloads.push(JSON.parse(bodyText));
      return new Response(JSON.stringify({ id: `wh-msg-${webhookPayloads.length}` }), { status: 200 });
    }
    if (u.includes('/channels/ch-debate-1/messages')) {
      botChannelPosts.push(JSON.parse(bodyText));
      return new Response(JSON.stringify({ id: `bot-msg-${botChannelPosts.length}` }), { status: 200 });
    }
    if (u.includes('/webhooks/app-debate/tok-debate-cmd')) {
      return new Response(JSON.stringify({ id: 'followup-1' }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const { token } = issueSessionToken();

  try {
    // 1. Autocomplete for /debate character2
    const autoRes = await handleDiscordInteraction({
      id: 'int-deb-auto',
      type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE,
      token: 'tok-deb-auto',
      guild_id: 'g-debate-1',
      channel_id: 'ch-debate-1',
      data: {
        name: 'debate',
        options: [{ name: 'character2', type: 3, value: 'Beta', focused: true }],
      },
    });
    assert.equal(autoRes.type, DISCORD_RESPONSE_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT);
    const choices = (autoRes.data as { choices: Array<{ value: string }> }).choices;
    assert.ok(choices.some((c) => c.value === 'DebaterBeta'));

    // 2. /debate slash command with scheduleBackground posts opener, 2 webhook turns (no Reply button), and closer
    const pending: Promise<void>[] = [];
    const cmdRes = await handleDiscordInteraction(
      {
        id: 'int-deb-cmd',
        application_id: 'app-debate',
        type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
        token: 'tok-debate-cmd',
        guild_id: 'g-debate-1',
        channel_id: 'ch-debate-1',
        member: { user: { id: 'u-mod', username: 'husSON' } },
        data: {
          name: 'debate',
          options: [
            { name: 'character1', type: 3, value: 'DebaterAlpha' },
            { name: 'character2', type: 3, value: 'DebaterBeta' },
            { name: 'topic', type: 3, value: 'Should AI rule the city?' },
            { name: 'rounds', type: 4, value: 1 },
          ],
        },
      },
      { scheduleBackground: (task) => pending.push(task) }
    );
    assert.equal(cmdRes.type, DISCORD_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
    await Promise.allSettled(pending);

    assert.equal(webhookPayloads.length, 2);
    assert.equal(webhookPayloads[0].username, 'DebaterAlpha');
    assert.equal(webhookPayloads[1].username, 'DebaterBeta');
    // Verify NO Reply buttons were attached
    assert.equal(webhookPayloads[0].components, undefined);
    assert.equal(webhookPayloads[1].components, undefined);
    // Moderator opener + closer posted to channel
    assert.ok(botChannelPosts.length >= 2);
    assert.match(String(botChannelPosts[0].content), /Character Debate/);
    assert.match(String(botChannelPosts[botChannelPosts.length - 1].content), /Debate Concluded/);

    // 3. Web Studio step-by-step endpoints (/api/debate/turn + /api/debate/finalize)
    const turnRes = await origFetch(`${baseUrl}/api/debate/turn`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        characterAId: charA.id,
        characterBId: charB.id,
        topic: 'Order vs Freedom',
        round: 1,
        totalRounds: 2,
        speaker: 'A',
        transcript: [],
      }),
    });
    assert.equal(turnRes.status, 200);
    const turnJson = (await turnRes.json()) as { turn: { character_name: string; content: string } };
    assert.equal(turnJson.turn.character_name, 'DebaterAlpha');
    assert.match(turnJson.turn.content, /Debate point/);

    // 4. Rejects same-character debate
    const badRes = await origFetch(`${baseUrl}/api/debate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        characterAId: charA.id,
        characterBId: charA.id,
        topic: 'Invalid matchup',
        rounds: 1,
      }),
    });
    assert.equal(badRes.status, 400);
  } finally {
    server.close();
    await deleteCharacter(charA.id);
    await deleteCharacter(charB.id);
    await clearActivityLogs();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
    if (origThKey === undefined) delete process.env.TOKENHARBOR_API_KEY;
    else process.env.TOKENHARBOR_API_KEY = origThKey;
  }
});

test('Settings API unlocks custom debate max rounds and /halt stops active debates cleanly', async () => {
  const http = await import('node:http');
  const { createApiApp } = await import('./app');
  const { issueSessionToken } = await import('./auth');
  const { clearActivityLogs, createCharacter, deleteCharacter, resetAppSettings } = await import('./db');

  await clearActivityLogs();
  await resetAppSettings();

  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origThKey = process.env.TOKENHARBOR_API_KEY;
  const origFetch = globalThis.fetch;

  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
  process.env.TOKENHARBOR_API_KEY = 'test-th-key';

  const charA = await createCharacter({
    name: 'HaltTesterA',
    personality_traits: ['stoic'],
    gender: 'Male',
    appearance: 'Iron coat',
    backstory: 'Debates patiently.',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: 'g-halt-1',
  });
  const charB = await createCharacter({
    name: 'HaltTesterB',
    personality_traits: ['fiery'],
    gender: 'Female',
    appearance: 'Gold visor',
    backstory: 'Counters swiftly.',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: 'g-halt-1',
  });

  const webhookPosts: string[] = [];
  const channelPosts: string[] = [];
  let turnCounter = 0;

  (globalThis as unknown as { fetch: unknown }).fetch = async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    const u = String(url);
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    if (u.includes('/chat/completions')) {
      turnCounter += 1;
      // Trigger /halt from Discord as soon as turn 3 starts generating
      if (turnCounter === 3) {
        await handleDiscordInteraction({
          id: 'int-halt-mid',
          type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
          token: 'tok-halt-mid',
          guild_id: 'g-halt-1',
          channel_id: 'ch-halt-1',
          member: { user: { id: 'u-stop', username: 'husSON' } },
          data: { name: 'halt' },
        });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `Argument #${turnCounter} presented sharply.` } }],
          usage: { total_tokens: 30 },
        }),
        { status: 200 }
      );
    }
    if (u.endsWith('/channels/ch-halt-1/webhooks')) {
      if ((init?.method || 'GET') === 'POST') {
        return new Response(JSON.stringify({ id: 'wh-h1', token: 'tok-h1' }), { status: 200 });
      }
      return new Response(
        JSON.stringify([{ id: 'wh-h1', token: 'tok-h1', name: 'HarborCord Personas' }]),
        { status: 200 }
      );
    }
    if (u.includes('/webhooks/wh-h1/tok-h1')) {
      webhookPosts.push(bodyText);
      return new Response(JSON.stringify({ id: `wh-halt-${webhookPosts.length}` }), { status: 200 });
    }
    if (u.includes('/channels/ch-halt-1/messages')) {
      channelPosts.push(bodyText);
      return new Response(JSON.stringify({ id: `ch-msg-${channelPosts.length}` }), { status: 200 });
    }
    if (u.includes('/webhooks/app-halt/')) {
      return new Response(JSON.stringify({ id: 'orig-1' }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const { token } = issueSessionToken();

  try {
    // 1. Update Settings to allow up to 40 rounds and 0ms delay for fast test
    const putRes = await origFetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        debateMaxRounds: 40,
        debateDelayMs: 0,
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as { settings: { debateMaxRounds: number } };
    assert.equal(putJson.settings.debateMaxRounds, 40);

    // 2. Calling /halt with no active debate returns ephemeral notice
    const idleHalt = await handleDiscordInteraction({
      id: 'int-halt-idle',
      type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
      token: 'tok-halt-idle',
      guild_id: 'g-halt-1',
      channel_id: 'ch-halt-1',
      member: { user: { id: 'u-stop', username: 'husSON' } },
      data: { name: 'halt' },
    });
    assert.match((idleHalt.data as { content: string }).content, /No active debate/);

    // 3. Start an 8-round /debate (> 5 rounds!) -> gets halted on turn 3 before completing all 16 turns
    const pending: Promise<void>[] = [];
    const debAck = await handleDiscordInteraction(
      {
        id: 'int-deb-8',
        application_id: 'app-halt',
        type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
        token: 'tok-deb-8',
        guild_id: 'g-halt-1',
        channel_id: 'ch-halt-1',
        member: { user: { id: 'u-start', username: 'husSON' } },
        data: {
          name: 'debate',
          options: [
            { name: 'character1', type: 3, value: 'HaltTesterA' },
            { name: 'character2', type: 3, value: 'HaltTesterB' },
            { name: 'topic', type: 3, value: 'Should debates have a 40 round cap?' },
            { name: 'rounds', type: 4, value: 8 },
          ],
        },
      },
      { scheduleBackground: (task) => pending.push(task) }
    );
    assert.equal(debAck.type, DISCORD_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
    await Promise.allSettled(pending);

    // Should have posted opener + 2 webhook turns + halted banner (stopped before turn 3 posted!)
    assert.equal(webhookPosts.length, 2);
    assert.ok(channelPosts.some((p) => p.includes('8 rounds')));
    assert.ok(channelPosts.some((p) => p.includes('Debate Halted') && p.includes('husSON')));

    // 4. Web Studio /api/debate/turn -> /api/debate/halt flow
    const step1 = await origFetch(`${baseUrl}/api/debate/turn`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        debateId: '00000000-0000-4000-8000-000000000777',
        characterAId: charA.id,
        characterBId: charB.id,
        topic: 'Testing Web Studio Halt',
        round: 1,
        totalRounds: 12,
        speaker: 'A',
        transcript: [],
        announceOpener: true,
      }),
    });
    assert.equal(step1.status, 200);
    const step1Json = (await step1.json()) as { halted: boolean; debateId: string };
    assert.equal(step1Json.halted, false);

    const haltWeb = await origFetch(`${baseUrl}/api/debate/halt`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ debateId: '00000000-0000-4000-8000-000000000777' }),
    });
    const haltWebJson = (await haltWeb.json()) as { haltedCount: number };
    assert.equal(haltWebJson.haltedCount, 1);

    const step2 = await origFetch(`${baseUrl}/api/debate/turn`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        debateId: '00000000-0000-4000-8000-000000000777',
        characterAId: charA.id,
        characterBId: charB.id,
        topic: 'Testing Web Studio Halt',
        round: 1,
        totalRounds: 12,
        speaker: 'B',
        transcript: [],
      }),
    });
    const step2Json = (await step2.json()) as { halted: boolean; haltedBy: string };
    assert.equal(step2Json.halted, true);
    assert.equal(step2Json.haltedBy, 'Web Studio');

    // 5. Reset settings
    const resetRes = await origFetch(`${baseUrl}/api/settings/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(resetRes.status, 200);
  } finally {
    server.close();
    await resetAppSettings();
    await deleteCharacter(charA.id);
    await deleteCharacter(charB.id);
    await clearActivityLogs();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
    if (origThKey === undefined) delete process.env.TOKENHARBOR_API_KEY;
    else process.env.TOKENHARBOR_API_KEY = origThKey;
  }
});

test('Stale debate session without heartbeat is automatically cleared and logged as an error', async () => {
  const {
    clearActivityLogs,
    getDebateSessionById,
    listActiveDebateSessions,
    listActivityLogs,
    startDebateSession,
  } = await import('./db');

  await clearActivityLogs();
  const staleId = '00000000-0000-4000-8000-000000000888';
  await startDebateSession({
    id: staleId,
    scopeKey: 'channel:ch-stale',
    channelId: 'ch-stale',
    characterAName: 'Joker',
    characterBName: 'Zlip Zlop',
    topic: 'Stale crash test',
    totalRounds: 50,
  });

  // Backdate updated_at/started_at? Instead pass tight staleMsOverride = 1ms after a 15ms wait
  await new Promise((r) => setTimeout(r, 20));

  const active = await listActiveDebateSessions(10);
  assert.equal(active.some((s) => s.id === staleId), false);

  const reconciled = await getDebateSessionById(staleId);
  assert.equal(reconciled?.status, 'halted');
  assert.match(reconciled?.halted_by || '', /Worker Timeout/);

  const logs = await listActivityLogs(10);
  const stallLog = logs.find(
    (l) => l.level === 'error' && l.title.includes('Debate stalled at Round 1/50')
  );
  assert.ok(stallLog, 'Expected an error log when stale debate worker was recovered');
  assert.match(stallLog.detail, /stopped sending heartbeats/i);

  // Calling listActiveDebateSessions again must NOT log duplicate stall errors
  await listActiveDebateSessions(10);
  const logsAfter = await listActivityLogs(10);
  const duplicateCount = logsAfter.filter((l) =>
    l.title.includes('Debate stalled at Round 1/50')
  ).length;
  assert.equal(duplicateCount, 1);
  await clearActivityLogs();
});

test('Long Discord debate hands off seamlessly across serverless chunks via /api/discord/debate-continue', async () => {
  const http = await import('node:http');
  const { createApiApp } = await import('./app');
  const {
    clearActivityLogs,
    createCharacter,
    deleteCharacter,
    listActiveDebateSessions,
    listActivityLogs,
    resetAppSettings,
    saveAppSettings,
  } = await import('./db');

  await clearActivityLogs();
  await resetAppSettings();
  await saveAppSettings({ debateDelayMs: 0, debateMaxRounds: 25 });

  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origThKey = process.env.TOKENHARBOR_API_KEY;
  const origAppUrl = process.env.APP_URL;
  const origFetch = globalThis.fetch;

  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
  process.env.TOKENHARBOR_API_KEY = 'test-th-key';

  const charA = await createCharacter({
    name: 'ChunkA',
    personality_traits: ['calm'],
    gender: 'Male',
    appearance: 'Silver jacket',
    backstory: 'Debates cleanly across chunks.',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: 'g-chunk',
  });
  const charB = await createCharacter({
    name: 'ChunkB',
    personality_traits: ['sharp'],
    gender: 'Female',
    appearance: 'Emerald coat',
    backstory: 'Replies quickly.',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: 'g-chunk',
  });

  const postedRounds: string[] = [];
  const channelBanners: string[] = [];
  let turnSeq = 0;

  (globalThis as unknown as { fetch: unknown }).fetch = async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    const u = String(url);
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    if (u.includes('/api/discord/debate-continue')) {
      return origFetch(url, init);
    }
    if (u.includes('/chat/completions')) {
      turnSeq += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `Chunked debate line ${turnSeq}.` } }],
          usage: { total_tokens: 25 },
        }),
        { status: 200 }
      );
    }
    if (u.endsWith('/channels/ch-chunk/webhooks')) {
      return new Response(
        JSON.stringify([{ id: 'wh-c1', token: 'tok-c1', name: 'HarborCord Personas' }]),
        { status: 200 }
      );
    }
    if (u.includes('/webhooks/wh-c1/tok-c1')) {
      const parsed = JSON.parse(bodyText) as { content?: string };
      postedRounds.push(parsed.content || '');
      return new Response(JSON.stringify({ id: `wh-c-${postedRounds.length}` }), { status: 200 });
    }
    if (u.includes('/channels/ch-chunk/messages')) {
      const parsed = JSON.parse(bodyText) as { content?: string };
      channelBanners.push(parsed.content || '');
      return new Response(JSON.stringify({ id: `ch-c-${channelBanners.length}` }), { status: 200 });
    }
    if (u.includes('/webhooks/app-chunk/')) {
      return new Response(JSON.stringify({ id: 'orig-chunk' }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  process.env.APP_URL = baseUrl;

  try {
    // 1. Unsigned /api/discord/debate-continue must fail with 401
    const badCont = await origFetch(`${baseUrl}/api/discord/debate-continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ debateId: 'fake', ts: Date.now(), sig: 'bad-sig' }),
    });
    assert.equal(badCont.status, 401);

    // 2. Run a 2-round (4-turn) debate with 1ms chunk budget -> forces handoff cleanly across chunks!
    const chunk1Tasks: Promise<void>[] = [];
    const ack = await handleDiscordInteraction(
      {
        id: 'int-chunk-deb',
        application_id: 'app-chunk',
        type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
        token: 'tok-chunk',
        guild_id: 'g-chunk',
        channel_id: 'ch-chunk',
        member: { user: { id: 'u-chunk', username: 'ChunkRunner' } },
        data: {
          name: 'debate',
          options: [
            { name: 'character1', type: 3, value: 'ChunkA' },
            { name: 'character2', type: 3, value: 'ChunkB' },
            { name: 'topic', type: 3, value: 'Multi-chunk serverless continuity' },
            { name: 'rounds', type: 4, value: 2 },
          ],
        },
      },
      {
        scheduleBackground: (t) => chunk1Tasks.push(t),
        maxDebateChunkDurationMs: 1,
        debateContinueDispatcher: async (debateId) => {
          const ts = Date.now();
          const sig = signDebateContinuation(debateId, ts);
          const handoffRes = await origFetch(`${baseUrl}/api/discord/debate-continue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ debateId, ts, sig }),
          });
          assert.equal(handoffRes.status, 202);
        },
      }
    );
    assert.equal(ack.type, DISCORD_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
    await Promise.allSettled(chunk1Tasks);

    // Wait briefly for the final chunk (with default 180s budget) spawned by /api/discord/debate-continue to finish all 4 turns
    const waitDeadline = Date.now() + 8000;
    while (Date.now() < waitDeadline) {
      if (channelBanners.some((b) => b.includes('Debate Concluded'))) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    assert.equal(postedRounds.length, 4, `Expected all 4 turns across chunks, got ${postedRounds.length}`);
    assert.ok(postedRounds[0].includes('[Round 1/2]'));
    assert.ok(postedRounds[1].includes('[Round 1/2]'));
    assert.ok(postedRounds[2].includes('[Round 2/2]'));
    assert.ok(postedRounds[3].includes('[Round 2/2]'));
    assert.ok(channelBanners.some((b) => b.includes('Debate Concluded') && b.includes('4 turns')));

    const activeLeft = await listActiveDebateSessions();
    assert.equal(activeLeft.length, 0);

    const logs = await listActivityLogs(20);
    assert.ok(logs.some((l) => l.title.includes('Debate started')));
    assert.ok(logs.some((l) => l.title.includes('Debate handoff')));
    assert.ok(logs.some((l) => l.title.includes('Debate completed')));
  } finally {
    server.close();
    await resetAppSettings();
    await deleteCharacter(charA.id);
    await deleteCharacter(charB.id);
    await clearActivityLogs();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = origAppUrl;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
    if (origThKey === undefined) delete process.env.TOKENHARBOR_API_KEY;
    else process.env.TOKENHARBOR_API_KEY = origThKey;
  }
});

test('/character edit lets creators edit only their own characters across Page 1 and Page 2 modals and syncs Discord role', async () => {
  const { createCharacter, getCharacter, clearActivityLogs } = await import('./db');

  await clearActivityLogs();
  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origFetch = globalThis.fetch;
  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';

  const ownChar = await createCharacter({
    creator_user_id: 'creator-1',
    creator_username: 'OwnerOne',
    guild_id: 'g-edit-1',
    name: 'Lyra Original',
    avatar_url: 'https://cdn.example.com/lyra.png',
    personality_traits: ['witty', 'curious'],
    gender: 'Female',
    appearance: 'Blue cloak and lantern.',
    backstory: 'Travels between forgotten clocktowers.',
    answer_length: 'medium',
    nsfw_enabled: false,
    speaking_style: 'Playful and brisk.',
    custom_instructions: 'Mention clockwork often.',
    discord_role_id: 'role-lyra-1',
  });

  const otherChar = await createCharacter({
    creator_user_id: 'creator-2',
    creator_username: 'OwnerTwo',
    guild_id: 'g-edit-1',
    name: 'Rex Foreign',
    personality_traits: ['fierce'],
    gender: 'Male',
    appearance: 'Red scarf.',
    backstory: 'Belongs to another user.',
    answer_length: 'short',
    nsfw_enabled: false,
  });

  const roleRenames: Array<{ url: string; body: string }> = [];
  (globalThis as unknown as { fetch: unknown }).fetch = async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    const u = String(url);
    if (u.includes('/guilds/g-edit-1/roles/role-lyra-1') && init?.method === 'PATCH') {
      roleRenames.push({ url: u, body: String(init.body || '') });
      return new Response(JSON.stringify({ id: 'role-lyra-1' }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    // 1. Autocomplete on /character edit filters strictly to creator-1's characters
    const autoRes = await handleDiscordInteraction({
      id: 'int-edit-auto',
      type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE,
      token: 'tok-auto',
      guild_id: 'g-edit-1',
      member: { user: { id: 'creator-1', username: 'OwnerOne' } },
      data: {
        name: 'character',
        options: [
          {
            type: 1,
            name: 'edit',
            options: [{ name: 'name', type: 3, value: '', focused: true }],
          },
        ],
      },
    });
    const choices = (autoRes.data as { choices: Array<{ value: string }> }).choices.map(
      (c) => c.value
    );
    assert.ok(choices.includes('Lyra Original'));
    assert.equal(choices.includes('Rex Foreign'), false);

    // 2. Attempting /character edit on someone else's character is rejected
    const forbiddenOpen = await handleDiscordInteraction({
      id: 'int-edit-deny-1',
      type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
      token: 'tok-deny-1',
      guild_id: 'g-edit-1',
      channel_id: 'ch-edit-1',
      member: { user: { id: 'creator-1', username: 'OwnerOne' } },
      data: {
        name: 'character',
        options: [{ type: 1, name: 'edit', options: [{ name: 'name', type: 3, value: 'Rex Foreign' }] }],
      },
    });
    assert.equal(forbiddenOpen.type, DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE);
    assert.match((forbiddenOpen.data as { content: string }).content, /only edit characters you created/i);

    // 3. Owner opening /character edit gets pre-filled Page 1 Modal
    const modal1 = await handleDiscordInteraction({
      id: 'int-edit-open',
      type: DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND,
      token: 'tok-open',
      guild_id: 'g-edit-1',
      channel_id: 'ch-edit-1',
      member: { user: { id: 'creator-1', username: 'OwnerOne' } },
      data: {
        name: 'character',
        options: [{ type: 1, name: 'edit', options: [{ name: 'name', type: 3, value: 'Lyra Original' }] }],
      },
    });
    assert.equal(modal1.type, DISCORD_RESPONSE_TYPE.MODAL);
    const modal1Data = modal1.data as { custom_id: string; components: Array<{ component: { custom_id: string; value?: string; options?: Array<{ value: string; default?: boolean }> } }> };
    assert.equal(modal1Data.custom_id, `char_edit_page1:${ownChar.id}`);
    assert.equal(
      modal1Data.components.find((c) => c.component.custom_id === 'character_name')?.component.value,
      'Lyra Original'
    );

    // 4. Non-owner directly forging char_edit_page1 modal submit is also rejected
    const forgedSubmit = await handleDiscordInteraction({
      id: 'int-edit-forge',
      type: DISCORD_INTERACTION_TYPE.MODAL_SUBMIT,
      token: 'tok-forge',
      guild_id: 'g-edit-1',
      channel_id: 'ch-edit-1',
      member: { user: { id: 'creator-2', username: 'Intruder' } },
      data: {
        custom_id: `char_edit_page1:${ownChar.id}`,
        components: [
          { type: 18, component: { type: 4, custom_id: 'character_name', value: 'Hacked' } },
          { type: 18, component: { type: 4, custom_id: 'appearance', value: 'Stolen' } },
        ],
      },
    });
    assert.match((forgedSubmit.data as { content: string }).content, /only edit characters you created/i);

    // 5. Owner submits Page 1 edits (omitting avatar keeps existing avatar!)
    const step1Submit = await handleDiscordInteraction({
      id: 'int-edit-p1-sub',
      type: DISCORD_INTERACTION_TYPE.MODAL_SUBMIT,
      token: 'tok-p1-sub',
      guild_id: 'g-edit-1',
      channel_id: 'ch-edit-1',
      member: { user: { id: 'creator-1', username: 'OwnerOne' } },
      data: {
        custom_id: `char_edit_page1:${ownChar.id}`,
        components: [
          { type: 18, component: { type: 4, custom_id: 'character_name', value: 'Lyra Updated' } },
          { type: 18, component: { type: 4, custom_id: 'personality_traits', value: 'bold, sharp' } },
          { type: 18, component: { type: 3, custom_id: 'gender', values: ['Non-binary'] } },
          { type: 18, component: { type: 4, custom_id: 'appearance', value: 'Silver cape and brass goggles.' } },
        ],
      },
    });
    const buttons = (
      step1Submit.data as { components: Array<{ components: Array<{ custom_id: string }> }> }
    ).components[0].components;
    const continueId = buttons.find((b) => b.custom_id.startsWith('char_edit_continue:'))!.custom_id;

    // 6. Clicking Continue opens pre-filled Page 2 Modal
    const modal2 = await handleDiscordInteraction({
      id: 'int-edit-cont',
      type: DISCORD_INTERACTION_TYPE.MESSAGE_COMPONENT,
      token: 'tok-cont',
      guild_id: 'g-edit-1',
      channel_id: 'ch-edit-1',
      member: { user: { id: 'creator-1', username: 'OwnerOne' } },
      data: { custom_id: continueId },
    });
    assert.equal(modal2.type, DISCORD_RESPONSE_TYPE.MODAL);
    const modal2Data = modal2.data as { custom_id: string; components: Array<{ component: { custom_id: string; value?: string } }> };
    assert.equal(
      modal2Data.components.find((c) => c.component.custom_id === 'speaking_style')?.component.value,
      'Playful and brisk.'
    );

    // 7. Submit Page 2 -> updates DB, preserves avatar, renames role!
    const doneRes = await handleDiscordInteraction({
      id: 'int-edit-p2-sub',
      type: DISCORD_INTERACTION_TYPE.MODAL_SUBMIT,
      token: 'tok-p2-sub',
      guild_id: 'g-edit-1',
      channel_id: 'ch-edit-1',
      member: { user: { id: 'creator-1', username: 'OwnerOne' } },
      data: {
        custom_id: modal2Data.custom_id,
        components: [
          { type: 18, component: { type: 4, custom_id: 'backstory', value: 'Rebuilt the sky observatory.' } },
          { type: 18, component: { type: 4, custom_id: 'speaking_style', value: 'Dry wit and poetic precision.' } },
          { type: 18, component: { type: 4, custom_id: 'custom_instructions', value: 'Always verify altitude.' } },
          { type: 18, component: { type: 3, custom_id: 'answer_length', values: ['long'] } },
          { type: 18, component: { type: 21, custom_id: 'nsfw_content', values: ['no'] } },
        ],
      },
    });
    assert.match((doneRes.data as { content: string }).content, /Updated \*\*Lyra Updated\*\*/);

    const fresh = await getCharacter(ownChar.id);
    assert.equal(fresh?.name, 'Lyra Updated');
    assert.equal(fresh?.avatar_url, 'https://cdn.example.com/lyra.png');
    assert.deepEqual(fresh?.personality_traits, ['bold', 'sharp']);
    assert.equal(fresh?.gender, 'Non-binary');
    assert.equal(fresh?.answer_length, 'long');
    assert.equal(fresh?.speaking_style, 'Dry wit and poetic precision.');
    assert.equal(fresh?.custom_instructions, 'Always verify altitude.');
    assert.equal(roleRenames.length, 1);
    assert.match(roleRenames[0].body, /Lyra Updated/);
  } finally {
    await deleteCharacter(ownChar.id);
    await deleteCharacter(otherChar.id);
    await clearActivityLogs();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
  }
});

test('Discord gateway replies cleanly under the character persona webhook with no fake reply workaround', async () => {
  const {
    clearActivityLogs,
    createCharacter,
    deleteCharacter,
    resetAppSettings,
  } = await import('./db');
  const { handleDiscordMessageEvent } = await import('./discordMessageHandler');

  await clearActivityLogs();
  await resetAppSettings();

  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origThKey = process.env.TOKENHARBOR_API_KEY;
  const origFetch = globalThis.fetch;

  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
  process.env.TOKENHARBOR_API_KEY = 'test-th-key';

  const char = await createCharacter({
    name: 'ReplyCleanBot',
    personality_traits: ['direct'],
    gender: 'Female',
    appearance: 'Silver jacket',
    backstory: 'Answers cleanly in Discord.',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: 'g-reply-clean',
  });

  const webhookPayloads: Array<Record<string, unknown>> = [];
  const channelReplyPayloads: Array<Record<string, unknown>> = [];

  (globalThis as unknown as { fetch: unknown }).fetch = async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    const u = String(url);
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    if (u.includes('/chat/completions')) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Clean answer without fake reply text.' } }],
          usage: { total_tokens: 20 },
        }),
        { status: 200 }
      );
    }
    if (u.endsWith('/channels/ch-reply-clean/webhooks')) {
      return new Response(
        JSON.stringify([{ id: 'wh-rc1', token: 'tok-rc1', name: 'HarborCord Personas' }]),
        { status: 200 }
      );
    }
    if (u.includes('/webhooks/wh-rc1/tok-rc1')) {
      webhookPayloads.push(JSON.parse(bodyText));
      return new Response(JSON.stringify({ id: `wh-rc-msg-${webhookPayloads.length}` }), { status: 200 });
    }
    if (u.includes('/channels/ch-reply-clean/messages')) {
      channelReplyPayloads.push(JSON.parse(bodyText));
      return new Response(JSON.stringify({ id: `bot-rc-msg-${channelReplyPayloads.length}` }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    await handleDiscordMessageEvent({
      id: 'user-msg-101',
      channel_id: 'ch-reply-clean',
      guild_id: 'g-reply-clean',
      content: '@ReplyCleanBot hello there',
      author: { id: 'u-101', username: 'husSON', bot: false },
    });

    assert.equal(webhookPayloads.length, 1);
    assert.equal(webhookPayloads[0].username, 'ReplyCleanBot');
    assert.equal(webhookPayloads[0].content, 'Clean answer without fake reply text.');
    assert.equal(channelReplyPayloads.length, 0);
  } finally {
    await resetAppSettings();
    await deleteCharacter(char.id);
    await clearActivityLogs();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
    if (origThKey === undefined) delete process.env.TOKENHARBOR_API_KEY;
    else process.env.TOKENHARBOR_API_KEY = origThKey;
  }
});

test('Web API creates and updates characters with unlimited traits, backstory, and appearance with zero truncation', async () => {
  const http = await import('node:http');
  const { createApiApp } = await import('./app');
  const { issueSessionToken } = await import('./auth');
  const { deleteCharacter, getCharacter } = await import('./db');

  const origFetch = globalThis.fetch;
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const { token } = issueSessionToken();

  const massiveBackstory = 'Chapter '.repeat(500) + 'A deeply expansive epic backstory with no limits.';
  const massiveAppearance = 'Details '.repeat(300) + 'Rich intricate appearance description with no limits.';
  const lotsOfTraits = Array.from({ length: 30 }, (_, i) => `trait-${i + 1}`);
  const longInstructions = 'Rule '.repeat(200) + 'Extensive custom behavior instructions.';

  let charId = '';
  try {
    const createRes = await origFetch(`${baseUrl}/api/characters`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'UnlimitedLoreHero',
        personality_traits: lotsOfTraits,
        gender: 'Non-binary',
        appearance: massiveAppearance,
        backstory: massiveBackstory,
        speaking_style: 'Eloquent and detailed.',
        example_dialogue: 'User: Tell me everything.\nHero: ' + 'Everything '.repeat(50),
        custom_instructions: longInstructions,
        answer_length: 'very_long',
      }),
    });
    assert.equal(createRes.status, 201);
    const createJson = (await createRes.json()) as { character: { id: string } };
    charId = createJson.character.id;

    const fetched = await getCharacter(charId);
    assert.ok(fetched);
    // Verify 100% of traits, backstory, appearance, and instructions are preserved without truncation
    assert.equal(fetched.personality_traits.length, 30);
    assert.equal(fetched.appearance, massiveAppearance);
    assert.equal(fetched.backstory, massiveBackstory);
    assert.equal(fetched.custom_instructions, longInstructions);

    // Verify PATCH also updates without truncating
    const updatedBackstory = massiveBackstory + ' And the story continues even further without any text limit.';
    const patchRes = await origFetch(`${baseUrl}/api/characters/${charId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        backstory: updatedBackstory,
      }),
    });
    assert.equal(patchRes.status, 200);

    const refetched = await getCharacter(charId);
    assert.equal(refetched?.backstory, updatedBackstory);
  } finally {
    server.close();
    if (charId) await deleteCharacter(charId);
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
  }
});

test('Discord message event passes complete 30KB+ risha_persona.json backstory and husSON lore to TokenHarbor without truncation', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { createCharacter, deleteCharacter } = await import('./db');
  const { handleDiscordMessageEvent } = await import('./discordMessageHandler');

  const personaJson = fs.readFileSync(path.resolve(process.cwd(), 'risha_persona.json'), 'utf8');
  const origFetch = globalThis.fetch;
  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origThKey = process.env.TOKENHARBOR_API_KEY;
  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
  process.env.TOKENHARBOR_API_KEY = 'test-th-key';

  const capturedSystemPrompts: string[] = [];
  const created = await createCharacter({
    creator_user_id: 'user-husson',
    creator_username: 'husSON',
    guild_id: 'guild-risha-test',
    name: 'ℜ𝔦𝔰𝔥𝔞𝔴',
    personality_traits: ['sharp-tongued', 'protective'],
    gender: 'Female',
    appearance: 'Pakistani girl from Lahore living in Dubai.',
    backstory: personaJson,
    answer_length: 'short',
    nsfw_enabled: false,
    discord_role_id: '9911223344',
  });

  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (url.includes('/chat/completions')) {
      const body = JSON.parse(String(init?.body || '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      capturedSystemPrompts.push(body.messages?.[0]?.content || '');
      return new Response(
        JSON.stringify({
          model: 'deepseek-v4.1-flash:free',
          choices: [{ message: { content: 'broh ofc ik husson co admin of robloxistan' } }],
          usage: { prompt_tokens: 9000, completion_tokens: 12, total_tokens: 9012 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/channels/chan-risha-test/webhooks') && (!init?.method || init.method === 'GET')) {
      return new Response(
        JSON.stringify([{ id: 'wh-risha', token: 'tok-risha', name: 'HarborCord Personas' }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/webhooks/wh-risha/tok-risha')) {
      return new Response(JSON.stringify({ id: 'msg-risha-reply-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const outcome = await handleDiscordMessageEvent({
      id: 'msg-user-husson-1',
      channel_id: 'chan-risha-test',
      guild_id: 'guild-risha-test',
      content: '<@&9911223344> dyk whose husson 💔 ?',
      author: {
        id: 'user-husson',
        username: 'opforever',
        global_name: 'husSON',
      },
    });

    assert.equal(outcome.handled, true);
    const chatSystemPrompt = capturedSystemPrompts[0] || '';
    assert.ok(chatSystemPrompt.includes('husSON (opforever / Hussain)'));
    assert.ok(chatSystemPrompt.includes('Current user talking to you: husSON (@opforever)'));
    assert.ok(chatSystemPrompt.includes('THE WALLS AND MEDDLE ABOUT DFGHYUJIO'));
  } finally {
    await deleteCharacter(created.id);
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
    if (origThKey === undefined) delete process.env.TOKENHARBOR_API_KEY;
    else process.env.TOKENHARBOR_API_KEY = origThKey;
  }
});

test('Settings API switches live between TokenHarbor and ElectronHub using deepseek-v4.1-flash-uncensored:free', async () => {
  const http = await import('node:http');
  const { createApiApp } = await import('./app');
  const { issueSessionToken } = await import('./auth');
  const { resetAppSettings } = await import('./db');

  const origFetch = globalThis.fetch;
  const origThKey = process.env.TOKENHARBOR_API_KEY;
  const origEhKey = process.env.ELECTRONHUB_API_KEY;
  process.env.TOKENHARBOR_API_KEY = 'test-th-key-switch';
  process.env.ELECTRONHUB_API_KEY = 'test-eh-key-switch';

  const calls: Array<{ url: string; auth: string; model: string }> = [];
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (url.includes('/chat/completions')) {
      const headers = (init?.headers || {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      calls.push({
        url,
        auth: headers.Authorization || '',
        model: body.model || '',
      });
      return new Response(
        JSON.stringify({
          model: body.model || 'unknown',
          choices: [{ message: { content: 'Harbor Online' } }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const { token } = issueSessionToken();

  try {
    // Switch to ElectronHub
    const saveRes = await origFetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ aiProvider: 'electronhub' }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = (await saveRes.json()) as {
      settings: { aiProvider: string };
      envDefaults: { electronHubConfigured: boolean; electronHubModel: string };
    };
    assert.equal(saveJson.settings.aiProvider, 'electronhub');
    assert.equal(saveJson.envDefaults.electronHubConfigured, true);
    assert.equal(saveJson.envDefaults.electronHubModel, 'deepseek-v4.1-flash-uncensored:free');

    // Health reflects ElectronHub
    const healthRes = await origFetch(`${baseUrl}/api/health`);
    const healthJson = (await healthRes.json()) as {
      tokenHarbor: { provider: string; providerLabel: string; model: string; configured: boolean };
    };
    assert.equal(healthJson.tokenHarbor.provider, 'electronhub');
    assert.equal(healthJson.tokenHarbor.providerLabel, 'ElectronHub');
    assert.equal(healthJson.tokenHarbor.model, 'deepseek-v4.1-flash-uncensored:free');
    assert.equal(healthJson.tokenHarbor.configured, true);

    // Test endpoint hits api.electronhub.ai with ELECTRONHUB_API_KEY
    const testEhRes = await origFetch(`${baseUrl}/api/tokenharbor/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(testEhRes.status, 200);
    const testEhJson = (await testEhRes.json()) as { ok: boolean; provider: string };
    assert.equal(testEhJson.ok, true);
    assert.equal(testEhJson.provider, 'electronhub');

    assert.equal(calls[0].url, 'https://api.electronhub.ai/v1/chat/completions');
    assert.equal(calls[0].auth, 'Bearer test-eh-key-switch');
    assert.equal(calls[0].model, 'deepseek-v4.1-flash-uncensored:free');

    // Switch back to TokenHarbor
    await origFetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ aiProvider: 'tokenharbor' }),
    });
    const testThRes = await origFetch(`${baseUrl}/api/tokenharbor/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(testThRes.status, 200);
    assert.equal(calls[1].url, 'https://tokenharbor.ai/v1/chat/completions');
    assert.equal(calls[1].auth, 'Bearer test-th-key-switch');
  } finally {
    await resetAppSettings();
    server.close();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origThKey === undefined) delete process.env.TOKENHARBOR_API_KEY;
    else process.env.TOKENHARBOR_API_KEY = origThKey;
    if (origEhKey === undefined) delete process.env.ELECTRONHUB_API_KEY;
    else process.env.ELECTRONHUB_API_KEY = origEhKey;
  }
});

test('POST /api/discord/send-message sends custom name/avatar and saved character messages to Discord channels', async () => {
  const http = await import('node:http');
  const { createApiApp } = await import('./app');
  const { issueSessionToken } = await import('./auth');
  const {
    createCharacter,
    deleteCharacter,
    getWebhookMessageCharacter,
    isMessageRepliesMuted,
  } = await import('./db');
  const { handleDiscordMessageEvent } = await import('./discordMessageHandler');

  const origFetch = globalThis.fetch;
  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  const origAppUrl = process.env.APP_URL;
  process.env.DISCORD_BOT_TOKEN = 'test-bot-token-sender';
  process.env.APP_URL = 'https://chai-eight-psi.vercel.app';

  const webhookPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
  let msgSeq = 0;

  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (url.includes('/channels/1507434278290587809/webhooks') && (!init?.method || init.method === 'GET')) {
      return new Response(
        JSON.stringify([{ id: 'wh-send-1', token: 'tok-send-1', name: 'HarborCord Personas' }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/webhooks/wh-send-1/tok-send-1')) {
      msgSeq += 1;
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      webhookPayloads.push({ url, body });
      return new Response(JSON.stringify({ id: `sent-msg-${msgSeq}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const savedChar = await createCharacter({
    creator_user_id: 'admin-sender-test',
    creator_username: 'husSON',
    guild_id: '140000000000000001',
    name: 'SenderPersona',
    avatar_url: 'data:image/png;base64,iVBORw0KGgo=',
    personality_traits: ['calm'],
    gender: 'Female',
    appearance: 'Silver cloak',
    backstory: 'Test character for web sender.',
    answer_length: 'short',
    nsfw_enabled: false,
  });

  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const { token } = issueSessionToken();

  try {
    // 1. Requires auth
    const unauthRes = await origFetch(`${baseUrl}/api/discord/send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channelId: '1507434278290587809',
        username: 'Ghost',
        content: 'hello',
      }),
    });
    assert.equal(unauthRes.status, 401);

    // 2. Rejects localhost/private avatar URLs
    const badAvatarRes = await origFetch(`${baseUrl}/api/discord/send-message`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        channelId: '1507434278290587809',
        username: 'Announcer',
        avatarUrl: 'http://127.0.0.1:8080/internal.png',
        content: 'hello',
      }),
    });
    assert.equal(badAvatarRes.status, 400);

    // 3. Sends as saved character with default-ON muteReplies (omitting muteReplies -> true)
    const mutedCharRes = await origFetch(`${baseUrl}/api/discord/send-message`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        guildId: '140000000000000001',
        channelId: '1507434278290587809',
        characterId: savedChar.id,
        username: 'SenderPersona',
        content: 'Manual message from web',
      }),
    });
    assert.equal(mutedCharRes.status, 200);
    const mutedJson = (await mutedCharRes.json()) as {
      ok: boolean;
      messageId: string;
      muteReplies: boolean;
      linkedCharacterId: string | null;
    };
    assert.equal(mutedJson.ok, true);
    assert.equal(mutedJson.messageId, 'sent-msg-1');
    assert.equal(mutedJson.muteReplies, true);
    assert.equal(mutedJson.linkedCharacterId, null);
    assert.equal(await isMessageRepliesMuted('sent-msg-1'), true);
    assert.equal(await getWebhookMessageCharacter('sent-msg-1'), null);

    // Replying in Discord to sent-msg-1 (even though author username matches 'SenderPersona') MUST NOT trigger AI
    const replyOutcome = await handleDiscordMessageEvent({
      id: 'discord-user-reply-to-muted-1',
      channel_id: '1507434278290587809',
      guild_id: '140000000000000001',
      content: 'wait why did you say that?',
      author: { id: 'human-reply-1', username: 'husSON', bot: false },
      referenced_message: {
        id: 'sent-msg-1',
        content: 'Manual message from web',
        webhook_id: 'wh-send-1',
        author: { id: 'wh-send-1', username: 'SenderPersona', bot: true },
      },
    });
    assert.equal(replyOutcome.handled, false);
    assert.equal(replyOutcome.reason, 'reply_to_muted_manual_message');

    // 4. Sends as saved character with muteReplies: false -> reply-linking + proxied avatar URL
    const charRes = await origFetch(`${baseUrl}/api/discord/send-message`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        guildId: '140000000000000001',
        channelId: '1507434278290587809',
        characterId: savedChar.id,
        username: 'Custom Alias',
        useCharacterAvatar: true,
        muteReplies: false,
        content: 'Hey chat, what did I miss?',
      }),
    });
    assert.equal(charRes.status, 200);
    const charJson = (await charRes.json()) as {
      ok: boolean;
      messageId: string;
      muteReplies: boolean;
      linkedCharacterId: string;
    };
    assert.equal(charJson.ok, true);
    assert.equal(charJson.muteReplies, false);
    assert.equal(charJson.linkedCharacterId, savedChar.id);
    assert.equal(webhookPayloads[1].body.username, 'Custom Alias');
    assert.match(
      String(webhookPayloads[1].body.avatar_url),
      new RegExp(`/api/characters/${savedChar.id}/avatar`)
    );
    const linkedCharId = await getWebhookMessageCharacter('sent-msg-2');
    assert.equal(linkedCharId, savedChar.id);
  } finally {
    await deleteCharacter(savedChar.id);
    server.close();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
    if (origAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = origAppUrl;
  }
});

test('GET /api/discord/channels/:channelId/messages fetches 100 latest messages and paginates older messages via before cursor', async () => {
  const http = await import('node:http');
  const { createApiApp } = await import('./app');
  const { issueSessionToken } = await import('./auth');

  const origFetch = globalThis.fetch;
  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  process.env.DISCORD_BOT_TOKEN = 'test-bot-token-history';

  const discordUrls: string[] = [];
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    if (url.includes('/channels/1507434278290587809/messages')) {
      discordUrls.push(url);
      if (url.includes('before=')) {
        // Older page with 2 remaining messages -> hasMore should be false
        return new Response(
          JSON.stringify([
            {
              id: '100000000000000099',
              content: 'Older message 2',
              timestamp: '2026-12-28T04:00:00.000Z',
              author: { id: '200000000000000001', username: 'opforever', global_name: 'husSON' },
            },
            {
              id: '100000000000000001',
              content: 'Very first message',
              timestamp: '2026-12-28T03:59:00.000Z',
              author: { id: '200000000000000002', username: 'friend' },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // Initial 100 newest messages (returned newest-first by Discord)
      const batch = Array.from({ length: 100 }, (_, i) => {
        const seq = 200 - i;
        return {
          id: `100000000000000${String(seq).padStart(3, '0')}`,
          content: `Message #${seq}`,
          timestamp: '2026-12-28T04:30:00.000Z',
          author: { id: '200000000000000001', username: 'opforever', global_name: 'husSON' },
        };
      });
      return new Response(JSON.stringify(batch), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const { token } = issueSessionToken();

  try {
    const unauth = await origFetch(`${baseUrl}/api/discord/channels/1507434278290587809/messages`);
    assert.equal(unauth.status, 401);

    const badChannel = await origFetch(`${baseUrl}/api/discord/channels/not-a-snowflake/messages`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(badChannel.status, 400);

    // 1. Fetch latest 100 messages
    const page1Res = await origFetch(
      `${baseUrl}/api/discord/channels/1507434278290587809/messages?limit=100`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    assert.equal(page1Res.status, 200);
    const page1 = (await page1Res.json()) as {
      ok: boolean;
      messages: Array<{ id: string; content: string; authorName: string }>;
      hasMore: boolean;
      oldestId: string;
      newestId: string;
    };
    assert.equal(page1.ok, true);
    assert.equal(page1.messages.length, 100);
    assert.equal(page1.hasMore, true);
    // Chronological: oldest first, newest last
    assert.equal(page1.messages[0].content, 'Message #101');
    assert.equal(page1.messages[99].content, 'Message #200');
    assert.equal(page1.oldestId, '100000000000000101');
    assert.equal(page1.newestId, '100000000000000200');
    assert.match(discordUrls[0], /limit=100$/);

    // 2. Scroll up to load older messages before oldestId
    const page2Res = await origFetch(
      `${baseUrl}/api/discord/channels/1507434278290587809/messages?limit=100&before=${page1.oldestId}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    assert.equal(page2Res.status, 200);
    const page2 = (await page2Res.json()) as {
      ok: boolean;
      messages: Array<{ id: string; content: string }>;
      hasMore: boolean;
    };
    assert.equal(page2.ok, true);
    assert.equal(page2.messages.length, 2);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.messages[0].content, 'Very first message');
    assert.equal(page2.messages[1].content, 'Older message 2');
    assert.match(discordUrls[1], /before=100000000000000101/);
  } finally {
    server.close();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
  }
});

test('37. Low-egress routing: listCharacterRefs and getCharacterAvatarRecord omit heavy fields, and plain chatter fast-paths cleanly', async () => {
  const {
    createCharacter,
    deleteCharacter,
    getCharacterAvatarRecord,
    listCharacterRefs,
  } = await import('./db');
  const { handleDiscordMessageEvent } = await import('./discordMessageHandler');

  const heavy = await createCharacter({
    name: 'EgressCheckPersona',
    avatar_url: 'data:image/png;base64,AAAA',
    personality_traits: ['sharp'],
    gender: 'Other',
    appearance: 'Silver coat',
    backstory: 'B'.repeat(2000),
    answer_length: 'short',
    nsfw_enabled: false,
    example_dialogue: 'D'.repeat(1000),
    guild_id: '140000000000000099',
  });

  try {
    const refs = await listCharacterRefs('140000000000000099');
    const foundRef = refs.find((r) => r.id === heavy.id);
    assert.ok(foundRef);
    assert.deepEqual(Object.keys(foundRef).sort(), [
      'created_at',
      'discord_role_id',
      'guild_id',
      'id',
      'name',
      'updated_at',
    ]);
    assert.equal('avatar_url' in foundRef, false);
    assert.equal('backstory' in foundRef, false);

    const avatarRec = await getCharacterAvatarRecord(heavy.id);
    assert.ok(avatarRec);
    assert.deepEqual(Object.keys(avatarRec).sort(), ['avatar_url', 'id', 'updated_at']);
    assert.equal(avatarRec.avatar_url, 'data:image/png;base64,AAAA');
    assert.equal('backstory' in avatarRec, false);

    // Plain chatter without mention/reply must return immediately without matching
    const chatter = await handleDiscordMessageEvent({
      id: 'egress-plain-chatter-1',
      channel_id: '1507434278290587809',
      guild_id: '140000000000000099',
      content: 'just chatting normally with friends lol',
      author: { id: 'human-egress-1', username: 'husSON', bot: false },
    });
    assert.equal(chatter.handled, false);
    assert.equal(chatter.reason, 'no_mention_or_reply_match');
  } finally {
    await deleteCharacter(heavy.id);
  }
});

test('38. GET /api/discord/members and POST /api/discord/broadcast send mentions across all or selected channels by all characters', async () => {
  const { createApiApp } = await import('./app');
  const { issueSessionToken } = await import('./auth');
  const { createCharacter, deleteCharacter, isMessageRepliesMuted } = await import('./db');

  const origFetch = globalThis.fetch;
  const origBotToken = process.env.DISCORD_BOT_TOKEN;
  process.env.DISCORD_BOT_TOKEN = 'test-bot-token-broadcast';

  const charOne = await createCharacter({
    name: 'BroadcastOne',
    avatar_url: 'https://cdn.discordapp.com/embed/avatars/1.png',
    personality_traits: ['bold'],
    gender: 'Other',
    appearance: 'Blue jacket',
    backstory: 'First test broadcaster',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: '140000000000000777',
  });
  const charTwo = await createCharacter({
    name: 'BroadcastTwo',
    avatar_url: 'https://cdn.discordapp.com/embed/avatars/2.png',
    personality_traits: ['witty'],
    gender: 'Other',
    appearance: 'Red scarf',
    backstory: 'Second test broadcaster',
    answer_length: 'short',
    nsfw_enabled: false,
    guild_id: '140000000000000777',
  });

  const postedMessages: Array<{ channelOrHook: string; username: string; content: string }> = [];
  let seqId = 1;

  (globalThis as unknown as { fetch: unknown }).fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method || 'GET').toUpperCase();

    if (url.includes('/guilds/140000000000000777/members')) {
      return new Response(
        JSON.stringify([
          {
            nick: 'husSON',
            user: { id: '222000000000000001', username: 'husson', global_name: 'husSON', bot: false },
          },
          {
            user: { id: '222000000000000002', username: 'helperbot', bot: true },
          },
        ]),
        { status: 200 }
      );
    }

    if (url.includes('/guilds/140000000000000777/channels')) {
      return new Response(
        JSON.stringify([
          { id: '333000000000000001', name: 'general', type: 0, position: 0 },
          { id: '333000000000000002', name: 'memes', type: 0, position: 1 },
        ]),
        { status: 200 }
      );
    }

    if (url.includes('/webhooks') && !url.includes('?wait=true')) {
      const chMatch = url.match(/channels\/(\d+)\/webhooks/);
      const chId = chMatch?.[1] || 'unknown';
      if (method === 'GET') {
        return new Response(
          JSON.stringify([{ id: `wh-${chId}`, token: `tok-${chId}`, name: 'HarborCord Personas' }]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ id: `wh-${chId}`, token: `tok-${chId}` }), { status: 200 });
    }

    if (url.includes('/webhooks/') && url.includes('?wait=true')) {
      const body = JSON.parse(String(init?.body || '{}')) as {
        username?: string;
        content?: string;
      };
      const id = `bc-msg-${seqId++}`;
      postedMessages.push({
        channelOrHook: url,
        username: body.username || '',
        content: body.content || '',
      });
      return new Response(JSON.stringify({ id }), { status: 200 });
    }

    return new Response(JSON.stringify({}), { status: 200 });
  };

  const app = createApiApp();
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const addr = server.address() as import('node:net').AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const token = issueSessionToken().token;

    // 1. Auth required
    const unauth = await origFetch(`${baseUrl}/api/discord/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allChannels: true, allCharacters: true, content: 'hi' }),
    });
    assert.equal(unauth.status, 401);

    // 2. Members endpoint lists guild members cleanly
    const memRes = await origFetch(
      `${baseUrl}/api/discord/members?guildId=140000000000000777`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    assert.equal(memRes.status, 200);
    const memJson = (await memRes.json()) as {
      ok: boolean;
      members: Array<{ id: string; displayName: string; isBot: boolean }>;
    };
    assert.equal(memJson.ok, true);
    assert.equal(memJson.members.length, 2);
    assert.equal(memJson.members[0].displayName, 'husSON');

    // 3. All channels + selected/all characters + mentionUserId + message
    const bcRes = await origFetch(`${baseUrl}/api/discord/broadcast`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        guildId: '140000000000000777',
        allChannels: true,
        characterIds: [charOne.id, charTwo.id],
        mentionUserId: '222000000000000001',
        content: 'wake up!',
      }),
    });
    assert.equal(bcRes.status, 200);
    const bcJson = (await bcRes.json()) as {
      ok: boolean;
      sentCount: number;
      muteReplies: boolean;
      results: Array<{ messageId: string; channelId: string; username: string }>;
    };
    assert.equal(bcJson.ok, true);
    assert.equal(bcJson.sentCount, 4); // 2 characters × 2 channels
    assert.equal(bcJson.muteReplies, true);
    assert.equal(postedMessages.length, 4);
    for (const m of postedMessages) {
      assert.equal(m.content, '<@222000000000000001> wake up!');
    }
    for (const r of bcJson.results) {
      assert.equal(await isMessageRepliesMuted(r.messageId), true);
    }

    // 4. Mention-only in a selected single channel with empty content
    postedMessages.length = 0;
    const pingRes = await origFetch(`${baseUrl}/api/discord/broadcast`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        guildId: '140000000000000777',
        channelIds: ['333000000000000001'],
        characterIds: [charOne.id],
        mentionUserId: '222000000000000001',
        content: '',
      }),
    });
    assert.equal(pingRes.status, 200);
    const pingJson = (await pingRes.json()) as { ok: boolean; sentCount: number };
    assert.equal(pingJson.ok, true);
    assert.equal(pingJson.sentCount, 1);
    assert.equal(postedMessages[0].content, '<@222000000000000001>');
  } finally {
    server.close();
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    if (origBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = origBotToken;
    await deleteCharacter(charOne.id);
    await deleteCharacter(charTwo.id);
  }
});





