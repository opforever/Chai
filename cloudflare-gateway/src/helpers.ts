export interface RawDiscordMessageData {
  id?: string;
  channel_id?: string;
  guild_id?: string | null;
  content?: string;
  webhook_id?: string | null;
  author?: {
    id?: string;
    username?: string;
    global_name?: string | null;
    bot?: boolean;
  };
  referenced_message?: {
    id?: string;
    content?: string;
    webhook_id?: string | null;
    author?: { id?: string; username?: string; bot?: boolean };
  } | null;
  message_reference?: {
    message_id?: string;
    channel_id?: string;
    guild_id?: string;
  } | null;
}

export function normalizeBotToken(raw: string | undefined | null): string {
  if (!raw) return '';
  return raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^Bot\s+/i, '')
    .trim();
}

/**
 * Normalizes VERCEL_RELAY_URL so whether the user enters
 * "https://chai-eight-psi.vercel.app" or
 * "https://chai-eight-psi.vercel.app/api/discord/message-event",
 * both resolve to the exact relay endpoint.
 */
export function normalizeRelayUrl(raw: string | undefined | null): string {
  if (!raw) return '';
  const cleaned = raw.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return '';
  const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(withScheme);
    const trimmedPath = parsed.pathname.replace(/\/+$/, '');
    if (!trimmedPath || trimmedPath === '/') {
      return `${parsed.origin}/api/discord/message-event`;
    }
    return `${parsed.origin}${trimmedPath}`;
  } catch {
    return '';
  }
}

export function buildGatewayRelayPayload(
  data: RawDiscordMessageData,
  botUserId: string | null
): Record<string, unknown> | null {
  if (!data.content || !data.channel_id || !data.author?.id) return null;
  if (data.author.bot || data.webhook_id) return null;

  const referencedMessage =
    data.referenced_message ??
    (data.message_reference?.message_id
      ? { id: data.message_reference.message_id }
      : null);

  // Skip plain chatter that cannot trigger any character mention, role ping, bot ping, or reply.
  const hasReply = Boolean(referencedMessage?.id);
  const refIsConfirmedHuman = Boolean(
    data.referenced_message?.author &&
      !data.referenced_message.author.bot &&
      !data.referenced_message.webhook_id
  );
  const hasMentionSyntax = data.content.includes('@');
  if (!hasMentionSyntax && (!hasReply || refIsConfirmedHuman)) {
    return null;
  }

  return {
    id: data.id ?? '',
    channel_id: data.channel_id,
    guild_id: data.guild_id ?? null,
    content: data.content,
    author: {
      id: data.author.id,
      username: data.author.username ?? 'User',
      global_name: data.author.global_name ?? null,
      bot: Boolean(data.author.bot),
    },
    webhook_id: data.webhook_id ?? null,
    referenced_message: referencedMessage,
    bot_user_id: botUserId,
  };
}

export function classifyDiscordCloseCode(code: number, reason?: string): {
  fatal: boolean;
  message: string;
  hint: string | null;
} {
  if (code === 4004) {
    return {
      fatal: true,
      message: 'WebSocket closed (4004: Authentication failed)',
      hint: 'Check DISCORD_BOT_TOKEN in Cloudflare Secrets — re-copy your Bot Token from Discord Developer Portal.',
    };
  }
  if (code === 4014) {
    return {
      fatal: true,
      message: 'WebSocket closed (4014: Used disallowed intents)',
      hint: 'Open Discord Developer Portal -> Bot -> Privileged Gateway Intents -> turn MESSAGE CONTENT INTENT ON and save, then open /reconnect.',
    };
  }
  if (code === 4013) {
    return {
      fatal: true,
      message: 'WebSocket closed (4013: Invalid intents)',
      hint: 'Verify bot intents configuration.',
    };
  }
  return {
    fatal: false,
    message: `WebSocket closed (${code}${reason ? `: ${reason}` : ''})`,
    hint: null,
  };
}
