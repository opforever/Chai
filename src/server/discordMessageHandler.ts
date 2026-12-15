import { resolveCharacterFromMessage } from '../core/characterPrompt.js';
import {
  getChannelWebhook,
  getWebhookMessageCharacter,
  listCharacters,
} from './db.js';
import {
  buildCharacterMessageComponents,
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
  event: DiscordGatewayMessageEvent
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

  const characters = await listCharacters(event.guild_id ?? null);
  if (characters.length === 0) {
    return { handled: false, reason: 'no_characters' };
  }

  let repliedCharacterId: string | null = null;
  if (event.referenced_message?.id) {
    repliedCharacterId = await getWebhookMessageCharacter(event.referenced_message.id);
    // Fallback: match by webhook author display name if message predates DB record
    if (!repliedCharacterId && event.referenced_message.author?.username) {
      const refName = event.referenced_message.author.username.trim().toLowerCase();
      const byName = characters.find((c) => c.name.trim().toLowerCase() === refName);
      if (byName) repliedCharacterId = byName.id;
    }
  }

  const channelHook = await getChannelWebhook(event.channel_id);

  const match = resolveCharacterFromMessage({
    content: event.content,
    characters,
    repliedCharacterId,
    activeChannelCharacterId: channelHook?.active_character_id ?? null,
    botUserId: event.bot_user_id ?? process.env.DISCORD_APPLICATION_ID ?? null,
  });

  if (!match) {
    return { handled: false, reason: 'no_mention_or_reply_match' };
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

  const speakerName = event.author.global_name || event.author.username || 'User';
  const result = await chatWithCharacter({
    characterId: match.character.id,
    scopeKey: `channel:${event.channel_id}`,
    authorId: event.author.id,
    authorName: speakerName,
    content: effectiveContent,
    discordMessageId: event.id,
    replyToId: event.referenced_message?.id ?? null,
    skipSnapshot: true,
    onReplyReady: async ({ reply }) => {
      if (!botToken) return;
      const sent = await sendCharacterWebhookMessage({
        channelId: event.channel_id,
        guildId: event.guild_id ?? null,
        characterId: match.character.id,
        username: match.character.name,
        avatarUrl: match.character.avatar_url,
        avatarVersion: match.character.updated_at,
        content: reply,
        components: buildCharacterMessageComponents(match.character.id),
        botToken,
      });

      if (!sent) {
        await sendChannelReplyMessage({
          channelId: event.channel_id,
          content: `**${match.character.name}:** ${reply}`,
          replyToMessageId: event.id,
          botToken,
        });
      }
    },
  });

  return {
    handled: true,
    characterName: match.character.name,
    matchType: match.matchType,
    reply: result.reply,
  };
}
