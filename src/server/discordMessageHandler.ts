import { resolveCharacterFromMessage } from '../core/characterPrompt.js';
import {
  appendActivityLog,
  getAppSettings,
  getChannelWebhook,
  getWebhookMessageCharacter,
  hasProcessedDiscordMessage,
  isMessageRepliesMuted,
  listCharacterRefs,
} from './db.js';
import {
  sendChannelReplyMessage,
  sendCharacterWebhookMessage,
  triggerChannelTyping,
} from './discordRest.js';
import { chatWithCharacter } from './memoryService.js';

export interface DiscordGatewayMessageEvent {
  id: string;
  channel_id: string;
  guild_id?: string | null;
  content: string;
  author: {
    id: string;
    username: string;
    global_name?: string | null;
    bot?: boolean;
  };
  webhook_id?: string | null;
  referenced_message?: {
    id: string;
    content?: string;
    webhook_id?: string | null;
    author?: { id: string; username: string; bot?: boolean };
  } | null;
  bot_user_id?: string | null;
}

const recentMessageIds = new Map<string, number>();
const DEDUPE_TTL_MS = 30_000;

function isDuplicateEvent(messageId: string): boolean {
  const now = Date.now();
  const seenAt = recentMessageIds.get(messageId);
  if (seenAt && now - seenAt < DEDUPE_TTL_MS) {
    return true;
  }
  recentMessageIds.set(messageId, now);
  if (recentMessageIds.size > 400) {
    for (const [id, ts] of recentMessageIds) {
      if (now - ts >= DEDUPE_TTL_MS) recentMessageIds.delete(id);
    }
  }
  return false;
}

/**
 * Processes a Discord MESSAGE_CREATE event (from the Gateway worker or
 * Vercel relay /api/discord/message-event) for replies and @mentions.
 */
export async function handleDiscordMessageEvent(
  event: DiscordGatewayMessageEvent,
  options?: { scheduleBackground?: (task: Promise<void>) => void }
): Promise<{
  handled: boolean;
  characterName?: string;
  matchType?: string;
  reply?: string;
  reason?: string;
}> {
  if (!event.content || event.author.bot || event.webhook_id) {
    return { handled: false, reason: 'ignored_bot_or_empty' };
  }
  if (event.id && isDuplicateEvent(event.id)) {
    return { handled: false, reason: 'duplicate_event' };
  }

  const botId = event.bot_user_id ?? process.env.DISCORD_APPLICATION_ID ?? null;
  const hasReplyRef = Boolean(event.referenced_message?.id);
  const hasRoleMention = /<@&\d{15,25}>/.test(event.content);
  const hasBotMention =
    Boolean(botId) &&
    (event.content.includes(`<@${botId}>`) || event.content.includes(`<@!${botId}>`));
  const hasAtSymbol = event.content.includes('@');

  // Zero-DB fast path: ignore plain Discord chatter that cannot mention or reply to any character.
  if (!hasReplyRef && !hasRoleMention && !hasBotMention && !hasAtSymbol) {
    return { handled: false, reason: 'no_mention_or_reply_match' };
  }

  // If a human replies to another confirmed human with no mentions, skip all DB lookups cleanly.
  const ref = event.referenced_message;
  const refIsConfirmedHuman = Boolean(
    ref?.author && !ref.author.bot && !ref.webhook_id
  );
  if (hasReplyRef && refIsConfirmedHuman && !hasRoleMention && !hasBotMention && !hasAtSymbol) {
    return { handled: false, reason: 'no_mention_or_reply_match' };
  }

  const startedAt = Date.now();
  const characters = await listCharacterRefs(event.guild_id ?? null);
  if (characters.length === 0) {
    await appendActivityLog({
      level: 'warn',
      source: 'gateway',
      title: 'Message skipped: no characters found',
      detail: `Channel ${event.channel_id} (guild ${event.guild_id ?? 'DM'}) has 0 characters.`,
      channel_id: event.channel_id,
    });
    return { handled: false, reason: 'no_characters' };
  }

  let repliedCharacterId: string | null = null;
  let repliedToMutedManualMessage = false;
  if (ref?.id && !refIsConfirmedHuman) {
    repliedToMutedManualMessage = await isMessageRepliesMuted(ref.id);
    if (!repliedToMutedManualMessage) {
      repliedCharacterId = await getWebhookMessageCharacter(ref.id);
      // Fallback: match by webhook author display name if message predates DB record
      if (!repliedCharacterId && ref.author?.username) {
        const refName = ref.author.username.trim().toLowerCase();
        const byName = characters.find((c) => c.name.trim().toLowerCase() === refName);
        if (byName) repliedCharacterId = byName.id;
      }
    }
  }

  // Cheap pre-match before fetching settings / webhook config from Supabase
  const preliminaryMatch = resolveCharacterFromMessage({
    content: event.content,
    characters,
    repliedCharacterId,
    activeChannelCharacterId: null,
    botUserId: botId,
  });

  if (!preliminaryMatch) {
    const repliedToBotOrWebhook = Boolean(ref?.webhook_id || ref?.author?.bot);
    const typedPlainAtMention = /(^|\s)@[a-z0-9_]/i.test(event.content);
    const looksIntended = hasBotMention || repliedToBotOrWebhook || typedPlainAtMention;

    if (looksIntended && !repliedToMutedManualMessage) {
      await appendActivityLog({
        level: 'warn',
        source: 'gateway',
        title: 'Mention or reply matched no character',
        detail: `Text: "${event.content.slice(0, 120)}" · Active char: none · Available: ${characters.map((c) => c.name).slice(0, 8).join(', ')}`,
        channel_id: event.channel_id,
      });
    }
    return {
      handled: false,
      reason: repliedToMutedManualMessage
        ? 'reply_to_muted_manual_message'
        : 'no_mention_or_reply_match',
    };
  }

  if (event.id && (await hasProcessedDiscordMessage(event.id))) {
    return { handled: false, reason: 'duplicate_event' };
  }

  const [channelHook, settings] = await Promise.all([
    preliminaryMatch.matchType === 'bot_mention'
      ? getChannelWebhook(event.channel_id)
      : Promise.resolve(null),
    preliminaryMatch.matchType === 'name_mention'
      ? getAppSettings()
      : Promise.resolve(null),
  ]);

  const rawMatch =
    preliminaryMatch.matchType === 'bot_mention' && channelHook?.active_character_id
      ? resolveCharacterFromMessage({
          content: event.content,
          characters,
          repliedCharacterId,
          activeChannelCharacterId: channelHook.active_character_id,
          botUserId: botId,
        })
      : preliminaryMatch;

  const match =
    rawMatch &&
    rawMatch.matchType === 'name_mention' &&
    settings &&
    !settings.allowPlainMentionInDiscord
      ? null
      : rawMatch;

  if (!match) {
    return {
      handled: false,
      reason: repliedToMutedManualMessage
        ? 'reply_to_muted_manual_message'
        : 'no_mention_or_reply_match',
    };
  }

  const botToken = process.env.DISCORD_BOT_TOKEN;
  if (botToken) {
    void triggerChannelTyping(event.channel_id, botToken);
  }

  // If user replied to another human while @mentioning a character, pass brief parent snippet
  let effectiveContent = match.cleanedContent;
  if (
    !repliedCharacterId &&
    event.referenced_message?.content &&
    event.referenced_message.author?.username
  ) {
    const parentSnippet = event.referenced_message.content.replace(/\s+/g, ' ').slice(0, 180);
    effectiveContent = `[Replying to ${event.referenced_message.author.username}: "${parentSnippet}"]\n${match.cleanedContent}`;
  }

  const displayName = (event.author.global_name || '').trim();
  const rawUsername = (event.author.username || '').trim();
  const speakerName =
    displayName && rawUsername && displayName.toLowerCase() !== rawUsername.toLowerCase()
      ? `${displayName} (@${rawUsername})`
      : displayName || rawUsername || 'User';
  const delivery: {
    method: 'webhook' | 'fallback_reply' | 'failed' | 'no_token';
  } = {
    method: botToken ? 'webhook' : 'no_token',
  };

  try {
    const result = await chatWithCharacter({
      characterId: match.character.id,
      scopeKey: `channel:${event.channel_id}`,
      authorId: event.author.id,
      authorName: speakerName,
      content: effectiveContent,
      discordMessageId: event.id,
      replyToId: event.referenced_message?.id ?? null,
      skipSnapshot: true,
      scheduleBackground: options?.scheduleBackground,
      onReplyReady: async ({ reply, character }) => {
        if (!botToken) return;

        const sent = await sendCharacterWebhookMessage({
          channelId: event.channel_id,
          guildId: event.guild_id ?? null,
          characterId: character.id,
          username: character.name,
          avatarUrl: character.avatar_url,
          avatarVersion: character.updated_at,
          content: reply,
          botToken,
        });

        if (!sent) {
          const fallback = await sendChannelReplyMessage({
            channelId: event.channel_id,
            content: `**${match.character.name}:** ${reply}`,
            replyToMessageId: event.id,
            characterId: match.character.id,
            botToken,
          });
          delivery.method = fallback ? 'fallback_reply' : 'failed';
        }
      },
    });

    await appendActivityLog({
      level:
        delivery.method === 'failed'
          ? 'error'
          : delivery.method === 'fallback_reply'
            ? 'warn'
            : 'info',
      source: delivery.method === 'webhook' ? 'gateway' : 'webhook',
      title:
        delivery.method === 'failed'
          ? `Reply generated but Discord failed to post (${match.character.name})`
          : delivery.method === 'fallback_reply'
            ? `Posted via fallback reply as ${match.character.name} (webhook failed)`
            : `Replied as ${match.character.name} (${match.matchType})`,
      detail:
        delivery.method === 'failed'
          ? 'Both Discord webhook and standard channel reply failed. Verify Manage Webhooks & Send Messages permissions.'
          : `${speakerName}: "${effectiveContent.slice(0, 90)}" → "${result.reply.slice(0, 120)}"`,
      channel_id: event.channel_id,
      character_name: match.character.name,
      latency_ms: Date.now() - startedAt,
    });

    return {
      handled: true,
      characterName: match.character.name,
      matchType: match.matchType,
      reply: result.reply,
    };
  } catch (err) {
    const errMsg = (err as Error).message || 'Unknown error';
    const isLlm = /tokenharbor|electronhub|empty completion|aborted|429|timeout/i.test(errMsg);
    await appendActivityLog({
      level: 'error',
      source: isLlm ? 'tokenharbor' : 'gateway',
      title: `Reply failed for ${match.character.name}`,
      detail: errMsg,
      channel_id: event.channel_id,
      character_name: match.character.name,
      latency_ms: Date.now() - startedAt,
    });

    if (botToken && event.channel_id) {
      const shortErr = errMsg.replace(/\s+/g, ' ').slice(0, 140);
      await sendChannelReplyMessage({
        channelId: event.channel_id,
        content: `*(${match.character.name} couldn't reply right now: ${shortErr})*`,
        replyToMessageId: event.id,
        botToken,
      });
    }

    throw err;
  }
}
