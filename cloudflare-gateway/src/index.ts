import {
  buildGatewayRelayPayload,
  classifyDiscordCloseCode,
  normalizeBotToken,
  normalizeRelayUrl,
  type RawDiscordMessageData,
} from './helpers.js';

export interface Env {
  DISCORD_GATEWAY: DurableObjectNamespace;
  DISCORD_BOT_TOKEN: string;
  VERCEL_RELAY_URL: string; // e.g. https://chai-eight-psi.vercel.app/api/discord/message-event
  GATEWAY_RELAY_SECRET?: string;
}

interface GatewayPayload {
  op: number;
  d: unknown;
  s?: number | null;
  t?: string | null;
}

const DEFAULT_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
// Guilds (1<<0) + GuildMessages (1<<9) + DirectMessages (1<<12) + MessageContent (1<<15)
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

export class DiscordGatewayDO implements DurableObject {
  private ws: WebSocket | null = null;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private botUserId: string | null = null;
  private botTag: string | null = null;
  private heartbeatIntervalMs = 41_250;
  private ackPending = false;
  private connected = false;
  private lastError: string | null = null;
  private lastHint: string | null = null;
  private lastRelayError: string | null = null;
  private lastEventAt: string | null = null;
  private lastCloseCode: number | null = null;
  private lastCloseAt: string | null = null;
  private eventsForwarded = 0;
  private retryAttempts = 0;
  private connectWaiters: Array<() => void> = [];

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env
  ) {
    this.state.blockConcurrencyWhile(async () => {
      this.seq = (await this.state.storage.get<number>('seq')) ?? null;
      this.sessionId = (await this.state.storage.get<string>('sessionId')) ?? null;
      this.resumeGatewayUrl =
        (await this.state.storage.get<string>('resumeGatewayUrl')) ?? null;
    });
  }

  private resolveWaiters(): void {
    if (this.connectWaiters.length === 0) return;
    const waiters = this.connectWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private async waitForConnectionSettle(timeoutMs: number): Promise<void> {
    if (this.connected || (this.lastError && this.lastHint)) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.connectWaiters.indexOf(done);
        if (idx >= 0) this.connectWaiters.splice(idx, 1);
        resolve();
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.connectWaiters.push(done);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const token = normalizeBotToken(this.env.DISCORD_BOT_TOKEN);
    const relayUrl = normalizeRelayUrl(this.env.VERCEL_RELAY_URL);
    const missingSecrets: string[] = [];
    if (!token) missingSecrets.push('DISCORD_BOT_TOKEN');
    if (!relayUrl) missingSecrets.push('VERCEL_RELAY_URL');

    if (url.pathname === '/reconnect') {
      this.retryAttempts = 0;
      this.sessionId = null;
      this.resumeGatewayUrl = null;
      this.seq = null;
      this.lastError = null;
      this.lastHint = null;
      this.lastRelayError = null;
      await this.state.storage.delete(['sessionId', 'resumeGatewayUrl', 'seq']);
      await this.closeSocket(1000, 'Manual reconnect');
      if (token) {
        await this.ensureConnected();
        await this.waitForConnectionSettle(3_000);
      }
    } else if (!this.connected && token) {
      await this.ensureConnected();
      if (url.hostname !== 'gateway.internal') {
        await this.waitForConnectionSettle(2_500);
      }
    }

    const relayHost = relayUrl ? new URL(relayUrl).origin : null;
    const status = missingSecrets.length > 0 ? 503 : 200;

    return Response.json(
      {
        ok: missingSecrets.length === 0 && !this.lastHint,
        connected: this.connected,
        botTag: this.botTag,
        botUserId: this.botUserId,
        relayUrlConfigured: Boolean(relayUrl),
        relayHost,
        missingSecrets,
        seq: this.seq,
        eventsForwarded: this.eventsForwarded,
        lastError: this.lastError,
        lastHint: this.lastHint,
        lastRelayError: this.lastRelayError,
        lastEventAt: this.lastEventAt,
        lastCloseCode: this.lastCloseCode,
        lastCloseAt: this.lastCloseAt,
        retryAttempts: this.retryAttempts,
        hasSession: Boolean(this.sessionId),
      },
      { status }
    );
  }

  async alarm(): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      await this.ensureConnected();
      return;
    }

    if (this.ackPending) {
      this.lastError = 'Missed Discord heartbeat ACK; reconnecting';
      await this.closeSocket(4000, 'Heartbeat zombie');
      await this.ensureConnected();
      return;
    }

    if (this.seq !== null) {
      await this.state.storage.put('seq', this.seq);
    }

    this.ackPending = true;
    this.sendPayload({ op: 1, d: this.seq });
    await this.state.storage.setAlarm(Date.now() + this.heartbeatIntervalMs);
  }

  private scheduleReconnectAlarm(): void {
    const delayMs = Math.min(30_000, 3_000 * Math.pow(2, this.retryAttempts));
    this.retryAttempts = Math.min(this.retryAttempts + 1, 4);
    void this.state.storage.setAlarm(Date.now() + delayMs);
  }

  private async ensureConnected(): Promise<void> {
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    const token = normalizeBotToken(this.env.DISCORD_BOT_TOKEN);
    if (!token) {
      this.lastError = 'DISCORD_BOT_TOKEN secret is not set on this Worker.';
      this.lastHint = 'Add DISCORD_BOT_TOKEN in Cloudflare Settings -> Variables and Secrets.';
      this.resolveWaiters();
      return;
    }

    try {
      const targetUrl = this.resumeGatewayUrl || DEFAULT_GATEWAY_URL;
      const ws = new WebSocket(targetUrl);
      this.ws = ws;
      this.ackPending = false;

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        void this.handleMessage(String(event.data));
      });

      ws.addEventListener('close', (event) => {
        if (this.ws !== ws) return;
        this.connected = false;
        this.ws = null;
        this.lastCloseCode = event.code;
        this.lastCloseAt = new Date().toISOString();
        const info = classifyDiscordCloseCode(event.code, event.reason);
        this.lastError = info.message;
        this.lastHint = info.hint;

        if (info.fatal) {
          this.sessionId = null;
          this.resumeGatewayUrl = null;
          this.seq = null;
          void this.state.storage.delete(['sessionId', 'resumeGatewayUrl', 'seq']);
          this.resolveWaiters();
          return;
        }

        if (this.seq !== null) {
          void this.state.storage.put('seq', this.seq);
        }
        this.scheduleReconnectAlarm();
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
        this.connected = false;
        this.lastError = 'Discord Gateway WebSocket error';
      });
    } catch (err) {
      this.connected = false;
      this.lastError = (err as Error).message;
      this.scheduleReconnectAlarm();
      this.resolveWaiters();
    }
  }

  private sendPayload(payload: GatewayPayload): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private async closeSocket(code: number, reason: string): Promise<void> {
    this.connected = false;
    const current = this.ws;
    this.ws = null;
    if (current) {
      try {
        current.close(code, reason);
      } catch {
        // ignore
      }
    }
  }

  private async handleMessage(raw: string): Promise<void> {
    let msg: GatewayPayload;
    try {
      msg = JSON.parse(raw) as GatewayPayload;
    } catch {
      return;
    }

    if (typeof msg.s === 'number') {
      this.seq = msg.s;
    }

    const token = normalizeBotToken(this.env.DISCORD_BOT_TOKEN);

    switch (msg.op) {
      case 10: {
        // HELLO
        const hello = (msg.d || {}) as { heartbeat_interval?: number };
        this.heartbeatIntervalMs = hello.heartbeat_interval ?? 41_250;
        this.ackPending = false;
        await this.state.storage.setAlarm(
          Date.now() + Math.min(5_000, this.heartbeatIntervalMs)
        );

        if (this.sessionId && this.seq !== null) {
          this.sendPayload({
            op: 6,
            d: {
              token,
              session_id: this.sessionId,
              seq: this.seq,
            },
          });
        } else {
          this.sendPayload({
            op: 2,
            d: {
              token,
              intents: INTENTS,
              properties: {
                os: 'cloudflare-worker',
                browser: 'harborcord',
                device: 'harborcord',
              },
            },
          });
        }
        break;
      }

      case 11: {
        this.ackPending = false;
        break;
      }

      case 1: {
        this.sendPayload({ op: 1, d: this.seq });
        break;
      }

      case 7: {
        this.lastError = 'Discord requested gateway reconnect (op 7)';
        await this.closeSocket(4000, 'Reconnect requested by Discord');
        await this.ensureConnected();
        await this.state.storage.setAlarm(Date.now() + 10_000);
        break;
      }

      case 9: {
        const resumable = Boolean(msg.d);
        if (!resumable) {
          this.sessionId = null;
          this.resumeGatewayUrl = null;
          this.seq = null;
          await this.state.storage.delete(['sessionId', 'resumeGatewayUrl', 'seq']);
        }
        await this.closeSocket(4000, 'Invalid session');
        await this.state.storage.setAlarm(Date.now() + 2_000);
        break;
      }

      case 0: {
        if (msg.t === 'READY') {
          const ready = (msg.d || {}) as {
            session_id?: string;
            resume_gateway_url?: string;
            user?: { id?: string; username?: string };
          };
          this.sessionId = ready.session_id ?? null;
          this.resumeGatewayUrl = ready.resume_gateway_url
            ? `${ready.resume_gateway_url.replace(/\/+$/, '')}/?v=10&encoding=json`
            : null;
          this.botUserId = ready.user?.id ?? null;
          this.botTag = ready.user?.username ?? 'Connected';
          this.connected = true;
          this.retryAttempts = 0;
          this.lastError = null;
          this.lastHint = null;
          if (this.sessionId) await this.state.storage.put('sessionId', this.sessionId);
          if (this.resumeGatewayUrl) {
            await this.state.storage.put('resumeGatewayUrl', this.resumeGatewayUrl);
          }
          if (this.seq !== null) {
            await this.state.storage.put('seq', this.seq);
          }
          this.resolveWaiters();
        } else if (msg.t === 'RESUMED') {
          this.connected = true;
          this.retryAttempts = 0;
          this.lastError = null;
          this.lastHint = null;
          this.resolveWaiters();
        } else if (msg.t === 'MESSAGE_CREATE') {
          const payload = buildGatewayRelayPayload(
            (msg.d || {}) as RawDiscordMessageData,
            this.botUserId
          );
          if (!payload) return;
          this.lastEventAt = new Date().toISOString();

          const relayUrl = normalizeRelayUrl(this.env.VERCEL_RELAY_URL);
          if (!relayUrl) {
            this.lastRelayError = 'VERCEL_RELAY_URL secret is not configured.';
            return;
          }

          const secret = (this.env.GATEWAY_RELAY_SECRET || '').trim();
          try {
            const res = await fetch(relayUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
              },
              body: JSON.stringify(payload),
            });
            if (res.ok) {
              this.eventsForwarded += 1;
              this.lastRelayError = null;
            } else {
              const errBody = await res.text();
              this.lastRelayError = `Relay HTTP ${res.status}: ${errBody.slice(0, 140)}`;
            }
          } catch (err) {
            this.lastRelayError = `Relay fetch error: ${(err as Error).message}`;
          }
        }
        break;
      }
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/favicon.ico') {
      return new Response(null, { status: 204 });
    }
    const id = env.DISCORD_GATEWAY.idFromName('harborcord-singleton');
    const stub = env.DISCORD_GATEWAY.get(id);
    return stub.fetch(request);
  },

  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    const id = env.DISCORD_GATEWAY.idFromName('harborcord-singleton');
    const stub = env.DISCORD_GATEWAY.get(id);
    await stub.fetch('https://gateway.internal/health');
  },
};
