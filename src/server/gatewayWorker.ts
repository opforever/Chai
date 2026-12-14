import { Client, GatewayIntentBits, Partials } from 'discord.js';
import {
  handleDiscordMessageEvent,
  type DiscordGatewayMessageEvent,
} from './discordMessageHandler';

let activeClient: Client | null = null;
let gatewayStatus: {
  connected: boolean;
  tag: string | null;
  lastError: string | null;
} = {
  connected: false,
  tag: null,
  lastError: null,
};

export function getGatewayStatus() {
  return { ...gatewayStatus };
}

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
  if (!token) return null;
  if (activeClient) return activeClient;

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel, Partials.Message],
  });

  client.once('ready', () => {
    gatewayStatus = {
      connected: true,
      tag: client.user?.tag ?? 'Connected',
      lastError: null,
    };
    console.log(`[HarborCord Gateway] Logged in as ${gatewayStatus.tag}`);
  });

  client.on('error', (err) => {
    gatewayStatus.lastError = err.message;
  });

  client.on('messageCreate', async (message) => {
    if (message.author.bot || message.webhookId) return;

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
        await fetch(options.forwardToVercelUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(options.relaySecret
              ? { Authorization: `Bearer ${options.relaySecret}` }
              : {}),
          },
          body: JSON.stringify(payload),
        });
      } else {
        await handleDiscordMessageEvent(payload);
      }
    } catch (err) {
      console.error('[HarborCord Gateway] messageCreate error:', (err as Error).message);
    }
  });

  try {
    await client.login(token);
    activeClient = client;
    return client;
  } catch (err) {
    gatewayStatus = {
      connected: false,
      tag: null,
      lastError: (err as Error).message,
    };
    return null;
  }
}
