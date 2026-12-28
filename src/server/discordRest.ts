import {
  getCachedPublicAppUrl,
  getChannelWebhook,
  recordWebhookMessage,
  upsertChannelWebhook,
} from './db.js';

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
            autocomplete: true,
          },
        ],
      },
      {
        type: 1,
        name: 'chat',
        description: 'Send a prompt to a character or open a Reply modal',
        options: [
          {
            type: 3,
            name: 'name',
            description: 'Character name',
            required: true,
            autocomplete: true,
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
        name: 'info',
        description: 'View a character card, traits, lore, and memory limits',
        options: [
          {
            type: 3,
            name: 'name',
            description: 'Character name',
            required: true,
            autocomplete: true,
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
            autocomplete: true,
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
        name: 'edit',
        description: 'Edit one of your own AI characters',
        options: [
          {
            type: 3,
            name: 'name',
            description: 'Name of your character to edit',
            required: true,
            autocomplete: true,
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
            autocomplete: true,
          },
        ],
      },
    ],
  },
  {
    name: 'talk',
    description: 'Quickly talk to the active channel character (or pick another)',
    options: [
      {
        type: 3,
        name: 'message',
        description: 'What you want to say',
        required: true,
      },
      {
        type: 3,
        name: 'character',
        description: 'Optional character name (defaults to the summoned channel character)',
        required: false,
        autocomplete: true,
      },
    ],
  },
  {
    name: 'debate',
    description: 'Start a live AI debate between two characters on a specific topic',
    options: [
      {
        type: 3, // STRING
        name: 'character1',
        description: 'First debater',
        required: true,
        autocomplete: true,
      },
      {
        type: 3, // STRING
        name: 'character2',
        description: 'Second debater',
        required: true,
        autocomplete: true,
      },
      {
        type: 3, // STRING
        name: 'topic',
        description: 'Topic for the characters to debate',
        required: true,
      },
      {
        type: 4, // INTEGER
        name: 'rounds',
        description: 'Number of debate rounds (up to your Web Settings limit)',
        required: false,
        min_value: 1,
      },
    ],
  },
  {
    name: 'halt',
    description: 'Stop the currently running character debate in this channel',
  },
  {
    type: 3, // MESSAGE Context Menu (Apps -> Reply to Character)
    name: 'Reply to Character',
  },
];

export function getPublicAppBaseUrl(): string | null {
  const runtimeOverride = getCachedPublicAppUrl().trim();
  if (runtimeOverride && /^https?:\/\//i.test(runtimeOverride)) {
    return runtimeOverride.replace(/\/+$/, '');
  }
  const explicit = (process.env.APP_URL || '').trim();
  if (explicit && /^https?:\/\//i.test(explicit)) {
    return explicit.replace(/\/+$/, '');
  }
  const prodHost = (process.env.VERCEL_PROJECT_PRODUCTION_URL || '').trim();
  if (prodHost) return `https://${prodHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}`;
  const vercelHost = (process.env.VERCEL_URL || '').trim();
  if (vercelHost) return `https://${vercelHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}`;
  return null;
}

export function resolveDiscordAvatarUrl(
  characterId: string,
  avatarUrl: string | null | undefined,
  avatarVersion?: string | null
): string | null {
  if (!avatarUrl) return null;
  const trimmed = avatarUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:image/') || trimmed.startsWith('/src/assets/images/')) {
    const base = getPublicAppBaseUrl();
    if (!base) return null;
    const version = avatarVersion ? encodeURIComponent(avatarVersion) : '';
    return version
      ? `${base}/api/characters/${characterId}/avatar?v=${version}`
      : `${base}/api/characters/${characterId}/avatar`;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function buildCharacterMessageComponents(
  _characterId: string,
  continueUrl?: string
) {
  if (!continueUrl) return [];
  return [
    {
      type: 1,
      components: [
        {
          type: 2,
          style: 5,
          label: 'Continue setup',
          url: continueUrl,
        },
      ],
    },
  ];
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function discordFetch<T>(
  path: string,
  botToken: string,
  init: RequestInit = {},
  attempt = 0
): Promise<T> {
  const res = await fetch(`${DISCORD_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bot ${botToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });

  if (res.status === 429 && attempt < 1) {
    const retryHeader = Number(res.headers.get('retry-after') || '0');
    let retrySec = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : 1;
    try {
      const json = (await res.json()) as { retry_after?: number };
      if (typeof json.retry_after === 'number' && json.retry_after > 0) {
        retrySec = json.retry_after;
      }
    } catch {
      // ignore parse failure
    }
    await sleep(Math.min(4000, Math.ceil(retrySec * 1000) + 100));
    return discordFetch<T>(path, botToken, init, attempt + 1);
  }

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Discord REST ${res.status} (${path}): ${body.slice(0, 220)}`);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function editOriginalInteractionResponse(params: {
  applicationId: string;
  interactionToken: string;
  content: string;
  components?: unknown[];
}): Promise<boolean> {
  try {
    const res = await fetch(
      `${DISCORD_API_BASE}/webhooks/${params.applicationId}/${params.interactionToken}/messages/@original`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: params.content.slice(0, 2000),
          ...(params.components && params.components.length > 0
            ? { components: params.components }
            : {}),
        }),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function deleteOriginalInteractionResponse(params: {
  applicationId: string;
  interactionToken: string;
}): Promise<void> {
  try {
    await fetch(
      `${DISCORD_API_BASE}/webhooks/${params.applicationId}/${params.interactionToken}/messages/@original`,
      { method: 'DELETE' }
    );
  } catch {
    // Non-fatal
  }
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

export interface DiscordGuildSummary {
  id: string;
  name: string;
  icon: string | null;
}

export async function listBotGuilds(botToken: string): Promise<DiscordGuildSummary[]> {
  try {
    const guilds = await discordFetch<
      Array<{ id: string; name: string; icon?: string | null }>
    >('/users/@me/guilds', botToken, { method: 'GET' });
    return (guilds ?? []).map((g) => ({
      id: g.id,
      name: g.name,
      icon: g.icon ?? null,
    }));
  } catch {
    return [];
  }
}

export interface DiscordTextChannelSummary {
  id: string;
  name: string;
  type: number;
}

export async function listGuildTextChannels(
  guildId: string,
  botToken: string
): Promise<DiscordTextChannelSummary[]> {
  try {
    const channels = await discordFetch<
      Array<{ id: string; name?: string; type: number; position?: number }>
    >(`/guilds/${guildId}/channels`, botToken, { method: 'GET' });
    return (channels ?? [])
      .filter((c) => c.type === 0 || c.type === 5)
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map((c) => ({
        id: c.id,
        name: c.name || c.id,
        type: c.type,
      }));
  } catch {
    return [];
  }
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

export async function updateDiscordRoleName(params: {
  guildId: string;
  roleId: string;
  name: string;
  botToken: string;
}): Promise<boolean> {
  try {
    await discordFetch(
      `/guilds/${params.guildId}/roles/${params.roleId}`,
      params.botToken,
      {
        method: 'PATCH',
        body: JSON.stringify({
          name: params.name.slice(0, 90),
          mentionable: true,
        }),
      }
    );
    return true;
  } catch {
    return false;
  }
}

export async function deleteDiscordRole(params: {
  guildId: string;
  roleId: string;
  botToken: string;
}): Promise<boolean> {
  try {
    await discordFetch(
      `/guilds/${params.guildId}/roles/${params.roleId}`,
      params.botToken,
      { method: 'DELETE' }
    );
    return true;
  } catch {
    return false;
  }
}

export async function ensureMentionableCharacterRole(params: {
  guildId: string;
  name: string;
  existingRoleId?: string | null;
  botToken: string;
}): Promise<string | null> {
  if (params.existingRoleId) {
    const ok = await updateDiscordRoleName({
      guildId: params.guildId,
      roleId: params.existingRoleId,
      name: params.name,
      botToken: params.botToken,
    });
    if (ok) return params.existingRoleId;
  }
  return createMentionableCharacterRole({
    guildId: params.guildId,
    name: params.name,
    botToken: params.botToken,
  });
}

export async function ensureChannelWebhook(params: {
  channelId: string;
  guildId: string | null;
  botToken: string;
  activeCharacterId?: string | null;
  forceRefresh?: boolean;
}): Promise<{ webhookId: string; webhookToken: string } | null> {
  if (!params.forceRefresh) {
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

export async function sendDiscordWebhookMessage(params: {
  channelId: string;
  guildId: string | null;
  username: string;
  avatarUrl: string | null;
  content: string;
  botToken: string;
  components?: unknown[];
  characterId?: string | null;
  avatarVersion?: string | null;
  recordForReplies?: boolean;
}): Promise<{ ok: true; messageId: string } | { ok: false; error: string }> {
  const cleanName = params.username.trim().slice(0, 80);
  const cleanContent = params.content.slice(0, 2000);
  if (!cleanName) {
    return { ok: false, error: 'Display name cannot be empty.' };
  }
  if (!cleanContent.trim()) {
    return { ok: false, error: 'Message content cannot be empty.' };
  }

  const payload: Record<string, unknown> = {
    username: cleanName,
    content: cleanContent,
    allowed_mentions: { parse: ['users', 'roles'] },
  };

  if (params.characterId) {
    const resolvedAvatar = resolveDiscordAvatarUrl(
      params.characterId,
      params.avatarUrl,
      params.avatarVersion
    );
    if (resolvedAvatar) {
      payload.avatar_url = resolvedAvatar;
    }
  } else if (params.avatarUrl && /^https?:\/\//i.test(params.avatarUrl.trim())) {
    payload.avatar_url = params.avatarUrl.trim();
  }

  if (params.components && params.components.length > 0) {
    payload.components = params.components;
  }

  const postWebhook = async (
    webhookId: string,
    webhookToken: string,
    attempt = 0
  ): Promise<{ id: string }> => {
    const res = await fetch(
      `${DISCORD_API_BASE}/webhooks/${webhookId}/${webhookToken}?wait=true`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    if (res.status === 429 && attempt < 1) {
      const retryHeader = Number(res.headers.get('retry-after') || '1');
      await sleep(Math.min(4000, Math.ceil(retryHeader * 1000) + 100));
      return postWebhook(webhookId, webhookToken, attempt + 1);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      let detail = `Webhook send failed (${res.status})`;
      try {
        const parsed = JSON.parse(errText) as { message?: string };
        if (parsed.message) detail = `Discord error (${res.status}): ${parsed.message}`;
      } catch {
        if (errText.trim()) detail = `${detail}: ${errText.slice(0, 160)}`;
      }
      const err = new Error(detail) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return (await res.json()) as { id: string };
  };

  const shouldLinkCharacter = Boolean(params.recordForReplies && params.characterId);
  const hook = await ensureChannelWebhook({
    channelId: params.channelId,
    guildId: params.guildId,
    botToken: params.botToken,
    activeCharacterId: shouldLinkCharacter ? params.characterId : undefined,
  });
  if (!hook) {
    return {
      ok: false,
      error:
        'Could not create or access a Discord webhook in that channel. Verify the bot has Manage Webhooks permission.',
    };
  }

  try {
    const msg = await postWebhook(hook.webhookId, hook.webhookToken);
    if (shouldLinkCharacter && params.characterId) {
      await recordWebhookMessage(msg.id, params.channelId, params.characterId);
    }
    return { ok: true, messageId: msg.id };
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 404 || status === 401) {
      // Cached webhook was deleted or rotated in Discord — refresh once and retry
      const refreshed = await ensureChannelWebhook({
        channelId: params.channelId,
        guildId: params.guildId,
        botToken: params.botToken,
        activeCharacterId: shouldLinkCharacter ? params.characterId : undefined,
        forceRefresh: true,
      });
      if (refreshed) {
        try {
          const msg = await postWebhook(refreshed.webhookId, refreshed.webhookToken);
          if (shouldLinkCharacter && params.characterId) {
            await recordWebhookMessage(msg.id, params.channelId, params.characterId);
          }
          return { ok: true, messageId: msg.id };
        } catch (retryErr) {
          return {
            ok: false,
            error: (retryErr as Error).message || 'Discord rejected the webhook message.',
          };
        }
      }
    }
    return {
      ok: false,
      error: (err as Error).message || 'Discord rejected the webhook message.',
    };
  }
}

export async function sendCharacterWebhookMessage(params: {
  channelId: string;
  guildId: string | null;
  characterId: string;
  username: string;
  avatarUrl: string | null;
  avatarVersion?: string | null;
  content: string;
  components?: unknown[];
  botToken: string;
}): Promise<{ messageId: string } | null> {
  const result = await sendDiscordWebhookMessage({
    ...params,
    recordForReplies: true,
  });
  return result.ok ? { messageId: result.messageId } : null;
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
  characterId?: string;
  botToken: string;
}): Promise<{ id: string } | null> {
  try {
    const sent = await discordFetch<{ id: string }>(
      `/channels/${params.channelId}/messages`,
      params.botToken,
      {
        method: 'POST',
        body: JSON.stringify({
          content: params.content.slice(0, 2000),
          allowed_mentions: { parse: ['users', 'roles'], replied_user: true },
          ...(params.replyToMessageId
            ? {
                message_reference: {
                  message_id: params.replyToMessageId,
                  fail_if_not_exists: false,
                },
              }
            : {}),
        }),
      }
    );
    if (sent?.id && params.characterId) {
      await recordWebhookMessage(sent.id, params.channelId, params.characterId);
    }
    return sent;
  } catch {
    return null;
  }
}
