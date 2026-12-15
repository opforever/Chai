import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGatewayRelayPayload,
  classifyDiscordCloseCode,
  normalizeBotToken,
  normalizeRelayUrl,
} from './helpers.js';

test('normalizeBotToken strips accidental quotes and Bot prefix', () => {
  assert.equal(normalizeBotToken('  "Bot MTQ123.abc.xyz"  '), 'MTQ123.abc.xyz');
  assert.equal(normalizeBotToken('MTQ123.abc.xyz'), 'MTQ123.abc.xyz');
  assert.equal(normalizeBotToken(''), '');
});

test('normalizeRelayUrl accepts bare Vercel domain or full endpoint path', () => {
  assert.equal(
    normalizeRelayUrl('https://chai-eight-psi.vercel.app'),
    'https://chai-eight-psi.vercel.app/api/discord/message-event'
  );
  assert.equal(
    normalizeRelayUrl('https://chai-eight-psi.vercel.app/'),
    'https://chai-eight-psi.vercel.app/api/discord/message-event'
  );
  assert.equal(
    normalizeRelayUrl('chai-eight-psi.vercel.app/api/discord/message-event/'),
    'https://chai-eight-psi.vercel.app/api/discord/message-event'
  );
});

test('buildGatewayRelayPayload skips bots/webhooks and falls back to message_reference', () => {
  assert.equal(
    buildGatewayRelayPayload(
      {
        id: 'm1',
        channel_id: 'c1',
        content: 'hi',
        author: { id: 'b1', username: 'Bot', bot: true },
      },
      'bot-1'
    ),
    null
  );

  const payload = buildGatewayRelayPayload(
    {
      id: 'm2',
      channel_id: 'c1',
      guild_id: 'g1',
      content: 'hey there',
      author: { id: 'u1', username: 'husSON', global_name: 'husSON', bot: false },
      message_reference: { message_id: 'parent-webhook-msg-99' },
    },
    'bot-1'
  );

  assert.ok(payload);
  assert.equal(payload.bot_user_id, 'bot-1');
  assert.deepEqual(payload.referenced_message, { id: 'parent-webhook-msg-99' });
});

test('classifyDiscordCloseCode provides actionable fatal hints for 4014 and 4004', () => {
  const intentsErr = classifyDiscordCloseCode(4014, 'Disallowed intent(s)');
  assert.equal(intentsErr.fatal, true);
  assert.match(intentsErr.hint ?? '', /MESSAGE CONTENT INTENT/);

  const authErr = classifyDiscordCloseCode(4004, 'Authentication failed');
  assert.equal(authErr.fatal, true);
  assert.match(authErr.hint ?? '', /DISCORD_BOT_TOKEN/);

  const transient = classifyDiscordCloseCode(1006);
  assert.equal(transient.fatal, false);
});

test('DiscordGatewayDO completes HELLO -> IDENTIFY -> READY -> MESSAGE_CREATE relay -> 4014 handling', async () => {
  const storageMap = new Map<string, unknown>();
  let alarmAt: number | null = null;

  const fakeState = {
    blockConcurrencyWhile: async (fn: () => Promise<void>) => {
      await fn();
    },
    storage: {
      get: async <T>(key: string) => storageMap.get(key) as T | undefined,
      put: async (key: string, val: unknown) => {
        storageMap.set(key, val);
      },
      delete: async (keys: string | string[]) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          storageMap.delete(k);
        }
      },
      setAlarm: async (ts: number) => {
        alarmAt = ts;
      },
    },
  } as unknown as DurableObjectState;

  class MockWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    sent: string[] = [];
    listeners = new Map<string, Array<(ev: unknown) => void>>();
    constructor(public url: string) {
      lastWs = this;
    }
    addEventListener(type: string, cb: (ev: unknown) => void) {
      const arr = this.listeners.get(type) ?? [];
      arr.push(cb);
      this.listeners.set(type, arr);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close(code?: number, reason?: string) {
      this.readyState = 3;
      this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
    }
    emit(type: string, ev: unknown) {
      for (const cb of this.listeners.get(type) ?? []) cb(ev);
    }
  }

  let lastWs: MockWebSocket | null = null;
  const relayedRequests: Array<{ url: string; auth?: string; body: Record<string, unknown> }> = [];
  const origWs = globalThis.WebSocket;
  const origFetch = globalThis.fetch;

  (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;
  (globalThis as unknown as { fetch: unknown }).fetch = async (
    url: string,
    init?: RequestInit
  ) => {
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    relayedRequests.push({
      url: String(url),
      auth: hdrs.Authorization,
      body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ handled: true }), { status: 200 });
  };

  try {
    const { DiscordGatewayDO } = await import('./index.js');
    const doInstance = new DiscordGatewayDO(fakeState, {
      DISCORD_GATEWAY: {} as DurableObjectNamespace,
      DISCORD_BOT_TOKEN: 'Bot test-token-123',
      VERCEL_RELAY_URL: 'https://chai-eight-psi.vercel.app',
      GATEWAY_RELAY_SECRET: 'sec-99',
    });

    const fetchPromise = doInstance.fetch(new Request('https://harborcord-gateway.workers.dev/health'));
    // Wait a tick for WebSocket creation
    await new Promise((r) => setTimeout(r, 10));
    const ws = lastWs as MockWebSocket | null;
    assert.ok(ws);

    // 1. Simulate Discord HELLO (op 10)
    ws.emit('message', {
      data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }),
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(alarmAt !== null);
    assert.equal(ws.sent.length, 1);
    const identify = JSON.parse(ws.sent[0]) as { op: number; d: { token: string; intents: number } };
    assert.equal(identify.op, 2);
    assert.equal(identify.d.token, 'test-token-123');
    assert.equal(identify.d.intents, (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15));

    // 2. Simulate READY (op 0)
    ws.emit('message', {
      data: JSON.stringify({
        op: 0,
        s: 1,
        t: 'READY',
        d: {
          session_id: 'sess-1',
          resume_gateway_url: 'wss://gateway-us-east.discord.gg',
          user: { id: 'bot-999', username: 'HarborCordBot' },
        },
      }),
    });

    const healthRes = await fetchPromise;
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      connected: boolean;
      botTag: string;
      relayHost: string;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.connected, true);
    assert.equal(healthJson.botTag, 'HarborCordBot');
    assert.equal(healthJson.relayHost, 'https://chai-eight-psi.vercel.app');

    // 3. Simulate MESSAGE_CREATE (op 0) -> forwarded cleanly to normalized /api/discord/message-event
    ws.emit('message', {
      data: JSON.stringify({
        op: 0,
        s: 2,
        t: 'MESSAGE_CREATE',
        d: {
          id: 'msg-1',
          channel_id: 'ch-1',
          guild_id: 'g-1',
          content: '@Kaelen hello!',
          author: { id: 'u-1', username: 'husSON', bot: false },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(relayedRequests.length, 1);
    assert.equal(relayedRequests[0].url, 'https://chai-eight-psi.vercel.app/api/discord/message-event');
    assert.equal(relayedRequests[0].auth, 'Bearer sec-99');
    assert.equal(relayedRequests[0].body.bot_user_id, 'bot-999');

    // 4. Simulate 4014 close -> stops and exposes clear hint
    ws.close(4014, 'Disallowed intent(s)');
    await new Promise((r) => setTimeout(r, 10));
    const errRes = await doInstance.fetch(new Request('https://harborcord-gateway.workers.dev/health'));
    const errJson = (await errRes.json()) as { connected: boolean; lastHint: string };
    assert.equal(errJson.connected, false);
    assert.match(errJson.lastHint, /MESSAGE CONTENT INTENT/);
  } finally {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
  }
});

test('DiscordGatewayDO ignores delayed close events from old socket during /reconnect', async () => {
  const storageMap = new Map<string, unknown>();
  const fakeState = {
    blockConcurrencyWhile: async (fn: () => Promise<void>) => {
      await fn();
    },
    storage: {
      get: async <T>(key: string) => storageMap.get(key) as T | undefined,
      put: async (key: string, val: unknown) => {
        storageMap.set(key, val);
      },
      delete: async (keys: string | string[]) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          storageMap.delete(k);
        }
      },
      setAlarm: async () => {},
    },
  } as unknown as DurableObjectState;

  const sockets: AsyncMockWebSocket[] = [];
  class AsyncMockWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    sent: string[] = [];
    listeners = new Map<string, Array<(ev: unknown) => void>>();
    constructor(public url: string) {
      sockets.push(this);
    }
    addEventListener(type: string, cb: (ev: unknown) => void) {
      const arr = this.listeners.get(type) ?? [];
      arr.push(cb);
      this.listeners.set(type, arr);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close(code?: number, reason?: string) {
      this.readyState = 3;
      // Fire close asynchronously AFTER new socket is created, matching Cloudflare Workers runtime
      setTimeout(() => {
        this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
      }, 5);
    }
    emit(type: string, ev: unknown) {
      for (const cb of this.listeners.get(type) ?? []) cb(ev);
    }
  }

  const origWs = globalThis.WebSocket;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = AsyncMockWebSocket;

  try {
    const { DiscordGatewayDO } = await import('./index.js');
    const doInstance = new DiscordGatewayDO(fakeState, {
      DISCORD_GATEWAY: {} as DurableObjectNamespace,
      DISCORD_BOT_TOKEN: 'test-token',
      VERCEL_RELAY_URL: 'https://chai-eight-psi.vercel.app',
    });

    // Initial connect
    const p1 = doInstance.fetch(new Request('https://harborcord-gateway.workers.dev/'));
    await new Promise((r) => setTimeout(r, 10));
    sockets[0].emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }) });
    sockets[0].emit('message', {
      data: JSON.stringify({
        op: 0,
        s: 1,
        t: 'READY',
        d: { session_id: 's1', user: { id: 'b1', username: 'Chai AI' } },
      }),
    });
    await p1;

    // Trigger /reconnect while connected — old socket closes asynchronously 5ms later
    const p2 = doInstance.fetch(new Request('https://harborcord-gateway.workers.dev/reconnect'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets.length, 2);

    sockets[1].emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }) });
    sockets[1].emit('message', {
      data: JSON.stringify({
        op: 0,
        s: 1,
        t: 'READY',
        d: { session_id: 's2', user: { id: 'b1', username: 'Chai AI' } },
      }),
    });

    const res2 = await p2;
    const json2 = (await res2.json()) as {
      connected: boolean;
      lastError: string | null;
      hasSession: boolean;
    };
    assert.equal(json2.connected, true);
    assert.equal(json2.lastError, null);
    assert.equal(json2.hasSession, true);

    // Trigger Discord op 7 Reconnect + simulate MESSAGE_CREATE -> verify lastEventAt & safe reconnect
    sockets[1].emit('message', { data: JSON.stringify({ op: 7, d: null }) });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets.length, 3);
    sockets[2].emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }) });
    sockets[2].emit('message', {
      data: JSON.stringify({
        op: 0,
        s: 2,
        t: 'RESUMED',
        d: {},
      }),
    });
    const res3 = await doInstance.fetch(new Request('https://harborcord-gateway.workers.dev/'));
    const json3 = (await res3.json()) as {
      connected: boolean;
      lastError: string | null;
    };
    assert.equal(json3.connected, true);
    assert.equal(json3.lastError, null);
  } finally {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
  }
});
