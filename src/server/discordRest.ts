import {
  getChannelWebhook,
  recordWebhookMessage,
  upsertChannelWebhook,
} from './db';

const DISCORD_API_BASE = 'https://discord.com/api/v10';

export const SLASH_COMMANDS_PAYLOAD = [
  {
    name: 'character',
    description: 'Create, summon, chat with, and manage custom AI characters',
    options: [
      {
        type: 1, // SUB_COMMAND
        name: 'create',
        description: 'Open the 2-step AI character creation wizard',
      },
      {
        type: 1,
        name: 'list',
        description: 'List all available AI characters in this server',
      },
      {
        type: 1,
        name: 'summon',
        description: 'Summon a character into this channel so you can reply or @mention them',
        options: [
          {
            type: 3, // STRING
            name: 'name',
            description: 'Name of the character to summon',
            required: true,
          },
        ],
      },
      {
        type: 1,
        name: 'chat',
        description: 'Send a prompt to a character or open the dashboard chat studio',
        options: [
          {
            type: 3,
            name: 'name',
            description: 'Character name',
            required: true,
          },
          {
            type: 3,
            name: 'message',
            description: 'Optional opening message to send right now',
            required: false,
          },
        ],
      },
      {
        type: 1,
        name: 'memory',
        description: 'Inspect or reset the bounded working memory for a character in this channel',
        options: [
          {
            type: 3,
            name: 'name',
            description: 'Character name',
            required: true,
          },
          {
            type: 3,
            name: 'action',
            description: 'Inspect or clear memory',
            required: false,
            choices: [
              { name: 'Inspect working memory', value: 'inspect' },
              { name: 'Clear channel memory', value: 'clear' },
            ],
          },
        ],
      },
      {
        type: 1,
        name: 'delete',
        description: 'Delete one of your custom characters',
        options: [
          {
            type: 3,
            name: 'name',
            description: 'Character name to delete',
            required: true,
          },
        ],
      },
    ],
  },
];

async function discordFetch<T>(
  path: string,
  botToken: string,
  init: RequestInit = {}
): Promise<T> {
  const res = await fetch(`${DISCORD_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bot ${botToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Discord REST ${res.status} (${path}): ${body.slice(0, 220)}`);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function registerSlashCommands(params: {
  applicationId: string;
  botToken: string;
  guildId?: string;
}): Promise<{ count: number; scope: 'guild' | 'global' }> {
  const endpoint = params.guildId
    ? `/applications/${params.applicationId}/guilds/${params.guildId}/commands`
    : `/applications/${params.applicationId}/commands`;

  const result = await discordFetch<unknown[]>(endpoint, params.botToken, {
    method: 'PUT',
    body: JSON.stringify(SLASH_COMMANDS_PAYLOAD),
  });

  return {
    count: Array.isArray(result) ? result.length : SLASH_COMMANDS_PAYLOAD.length,
    scope: params.guildId ? 'guild' : 'global',
  };
}

export async function createMentionableCharacterRole(params: {
  guildId: string;
  name: string;
  botToken: string;
}): Promise<string | null> {
  try {
    const role = await discordFetch<{ id: string }>(
      `/guilds/${params.guildId}/roles`,
      params.botToken,
      {
        method: 'POST',
        body: JSON.stringify({
          name: params.name.slice(0, 90),
          mentionable: true,
          color: 0x5865f2,
        }),
      }
    );
    return role.id;
  } catch {
    // Gracefully skip if bot lacks MANAGE_ROLES permission
    return null;
  }
}

export async function ensureChannelWebhook(params: {
  channelId: string;
  guildId: string | null;
  botToken: string;
  activeCharacterId?: string | null;
}): Promise<{ webhookId: string; webhookToken: string } | null> {
  const cached = await getChannelWebhook(params.channelId);
  if (cached?.webhook_id && cached?.webhook_token) {
    if (params.activeCharacterId && cached.active_character_id !== params.activeCharacterId) {
      await upsertChannelWebhook({
        channel_id: params.channelId,
        guild_id: params.guildId,
        webhook_id: cached.webhook_id,
        webhook_token: cached.webhook_token,
        active_character_id: params.activeCharacterId,
      });
    }
    return { webhookId: cached.webhook_id, webhookToken: cached.webhook_token };
  }

  try {
    const existingList = await discordFetch<
      Array<{ id: string; token?: string; name: string }>
    >(`/channels/${params.channelId}/webhooks`, params.botToken, { method: 'GET' });

    const reusable = existingList.find((w) => w.token && w.name === 'HarborCord Personas');
    if (reusable?.token) {
      await upsertChannelWebhook({
        channel_id: params.channelId,
        guild_id: params.guildId,
        webhook_id: reusable.id,
        webhook_token: reusable.token,
        active_character_id: params.activeCharacterId ?? null,
      });
      return { webhookId: reusable.id, webhookToken: reusable.token };
    }

    const created = await discordFetch<{ id: string; token?: string }>(
      `/channels/${params.channelId}/webhooks`,
      params.botToken,
      {
        method: 'POST',
        body: JSON.stringify({ name: 'HarborCord Personas' }),
      }
    );

    if (!created.token) return null;

    await upsertChannelWebhook({
      channel_id: params.channelId,
      guild_id: params.guildId,
      webhook_id: created.id,
      webhook_token: created.token,
      active_character_id: params.activeCharacterId ?? null,
    });

    return { webhookId: created.id, webhookToken: created.token };
  } catch {
    return null;
  }
}

export async function sendCharacterWebhookMessage(params: {
  channelId: string;
  guildId: string | null;
  characterId: string;
  username: string;
  avatarUrl: string | null;
  content: string;
  components?: unknown[];
  botToken: string;
}): Promise<{ messageId: string } | null> {
  const hook = await ensureChannelWebhook({
    channelId: params.channelId,
    guildId: params.guildId,
    botToken: params.botToken,
    activeCharacterId: params.characterId,
  });
  if (!hook) return null;

  const payload: Record<string, unknown> = {
    username: params.username.slice(0, 80),
    content: params.content.slice(0, 2000),
    allowed_mentions: { parse: ['users', 'roles'] },
  };
  if (params.avatarUrl && /^https?:\/\//i.test(params.avatarUrl)) {
    payload.avatar_url = params.avatarUrl;
  }
  if (params.components && params.components.length > 0) {
    payload.components = params.components;
  }

  const send = async (webhookId: string, webhookToken: string) => {
    const res = await fetch(
      `${DISCORD_API_BASE}/webhooks/${webhookId}/${webhookToken}?wait=true`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    if (!res.ok) {
      throw new Error(`Webhook send failed (${res.status})`);
    }
    return (await res.json()) as { id: string };
  };

  try {
    const msg = await send(hook.webhookId, hook.webhookToken);
    await recordWebhookMessage(msg.id, params.channelId, params.characterId);
    return { messageId: msg.id };
  } catch {
    // Retry once by creating a fresh webhook if the cached one was deleted in Discord
    return null;
  }
}

export async function triggerChannelTyping(
  channelId: string,
  botToken: string
): Promise<void> {
  try {
    await fetch(`${DISCORD_API_BASE}/channels/${channelId}/typing`, {
      method: 'POST',
      headers: { Authorization: `Bot ${botToken}` },
    });
  } catch {
    // Non-fatal
  }
}

export async function sendChannelReplyMessage(params: {
  channelId: string;
  content: string;
  replyToMessageId?: string;
  botToken: string;
}): Promise<{ id: string } | null> {
  try {
    return await discordFetch<{ id: string }>(
      `/channels/${params.channelId}/messages`,
      params.botToken,
      {
        method: 'POST',
        body: JSON.stringify({
          content: params.content.slice(0, 2000),
          ...(params.replyToMessageId
            ? { message_reference: { message_id: params.replyToMessageId } }
            : {}),
        }),
      }
    );
  } catch {
    return null;
  }
}
