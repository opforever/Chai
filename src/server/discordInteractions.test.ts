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
