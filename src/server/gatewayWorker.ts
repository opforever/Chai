import { Client, GatewayIntentBits, Partials } from 'discord.js';
import {
  handleDiscordMessageEvent,
  type DiscordGatewayMessageEvent,
} from './discordMessageHandler.js';
import { getGatewayStatus, setGatewayStatus } from './gatewayState.js';

export { getGatewayStatus };

let activeClient: Client | null = null;

/**
 * Starts the Discord Gateway WebSocket client (for local/worker 24/7 MESSAGE_CREATE listening).
 * If `forwardToVercelUrl` is provided, forwards events to Vercel `/api/discord/message-event`.
 */
export async function startDiscordGateway(options?: {
  botToken?: string;
  forwardToVercelUrl?: string;
  relaySecret?: string;
}): Promise<Client | null> {
  const token = (options?.botToken || process.env.DISCORD_BOT_TOKEN || '').trim();
  if (!token) {
    setGatewayStatus({ lastStage: 'missing_token', lastError: 'DISCORD_BOT_TOKEN is missing.' });
    return null;
  }
  if (activeClient) return activeClient;

  setGatewayStatus({ lastStage: 'preflight_gateway_bot', lastError: null });

  // Fast preflight so Cloudflare/Discord 429s or invalid tokens surface immediately instead of hanging silently
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const probe = await fetch('https://discord.com/api/v10/gateway/bot', {
      headers: { Authorization: `Bot ${token}` },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (probe.status === 429) {
      const retryAfter = probe.headers.get('retry-after') || 'unknown';
      const msg = `Discord/Cloudflare 429 rate limit on this host IP (retry-after: ${retryAfter}s).`;
      console.error(`[HarborCord Gateway] ${msg}`);
      setGatewayStatus({ connected: false, lastStage: 'rate_limited_429', lastError: msg });
      return null;
    }
    if (!probe.ok) {
      const text = await probe.text();
      const msg = `Discord /gateway/bot HTTP ${probe.status}: ${text.slice(0, 180)}`;
      console.error(`[HarborCord Gateway] ${msg}`);
      setGatewayStatus({ connected: false, lastStage: `preflight_${probe.status}`, lastError: msg });
      return null;
    }
  } catch (err) {
    const msg = `Preflight error reaching Discord Gateway API: ${(err as Error).message}`;
    console.error(`[HarborCord Gateway] ${msg}`);
    setGatewayStatus({ connected: false, lastStage: 'preflight_network_error', lastError: msg });
    return null;
  }

  setGatewayStatus({ lastStage: 'connecting_websocket' });

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel, Partials.Message],
  });

  client.once('clientReady', () => {
    const tag = client.user?.tag ?? 'Connected';
    setGatewayStatus({
      connected: true,
      tag,
      lastError: null,
      lastStage: 'ready',
    });
    console.log(`[HarborCord Gateway] Logged in as ${tag}`);
  });

  client.rest.on('rateLimited', (info) => {
    const msg = `REST rateLimited on ${info.route} (${info.timeToReset}ms)`;
    console.warn(`[HarborCord Gateway] ${msg}`);
    setGatewayStatus({ lastError: msg });
  });

  client.on('shardError', (err) => {
    console.error('[HarborCord Gateway] shardError:', err.message);
    setGatewayStatus({ connected: false, lastError: err.message, lastStage: 'shard_error' });
  });

  client.on('shardDisconnect', (event) => {
    const msg = `WebSocket closed (code ${event.code})`;
    console.warn(`[HarborCord Gateway] ${msg}`);
    setGatewayStatus({ connected: false, lastError: msg, lastStage: 'disconnected' });
  });

  client.on('error', (err) => {
    console.error('[HarborCord Gateway] client error:', err.message);
    setGatewayStatus({ lastError: err.message });
  });

  client.on('messageCreate', async (message) => {
    if (message.author.bot || message.webhookId) return;

    const current = getGatewayStatus();
    setGatewayStatus({ eventsReceived: (current.eventsReceived ?? 0) + 1 });

    let referenced: DiscordGatewayMessageEvent['referenced_message'] = null;
    if (message.reference?.messageId) {
      try {
        const refMsg = await message.fetchReference();
        referenced = {
          id: refMsg.id,
          webhook_id: refMsg.webhookId,
          author: {
            id: refMsg.author.id,
            username: refMsg.author.username,
            bot: refMsg.author.bot,
          },
        };
      } catch {
        referenced = { id: message.reference.messageId };
      }
    }

    const payload: DiscordGatewayMessageEvent = {
      id: message.id,
      channel_id: message.channelId,
      guild_id: message.guildId,
      content: message.content,
      author: {
        id: message.author.id,
        username: message.author.username,
        global_name: message.author.globalName,
        bot: message.author.bot,
      },
      webhook_id: message.webhookId,
      referenced_message: referenced,
      bot_user_id: client.user?.id ?? null,
    };

    try {
      if (options?.forwardToVercelUrl) {
        const res = await fetch(options.forwardToVercelUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(options.relaySecret
              ? { Authorization: `Bearer ${options.relaySecret}` }
              : {}),
          },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const errText = await res.text();
          const errMsg = `Vercel relay HTTP ${res.status}: ${errText.slice(0, 180)}`;
          console.error(`[HarborCord Gateway] ${errMsg}`);
          setGatewayStatus({ lastForwardError: errMsg });
        } else {
          const latest = getGatewayStatus();
          setGatewayStatus({
            eventsForwarded: (latest.eventsForwarded ?? 0) + 1,
            lastForwardError: null,
          });
        }
      } else {
        await handleDiscordMessageEvent(payload);
      }
    } catch (err) {
      const errMsg = (err as Error).message;
      console.error('[HarborCord Gateway] messageCreate error:', errMsg);
      setGatewayStatus({ lastForwardError: errMsg });
    }
  });

  try {
    await client.login(token);
    activeClient = client;
    return client;
  } catch (err) {
    const errMsg = (err as Error).message;
    console.error('[HarborCord Gateway] login failed:', errMsg);
    setGatewayStatus({
      connected: false,
      tag: null,
      lastStage: 'login_failed',
      lastError: errMsg,
    });
    return null;
  }
}
