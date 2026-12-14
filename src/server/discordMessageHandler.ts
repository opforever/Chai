import { resolveCharacterFromMessage } from '../core/characterPrompt.js';
import {
  getChannelWebhook,
  getWebhookMessageCharacter,
  listCharacters,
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
    webhook_id?: string | null;
    author?: { id: string; username: string; bot?: boolean };
  } | null;
  bot_user_id?: string | null;
}

/**
 * Processes a Discord MESSAGE_CREATE event (from either the built-in Gateway or
 * the Vercel HTTP Bridge /api/discord/message-event) for replies and @mentions.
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

  const speakerName = event.author.global_name || event.author.username || 'User';
  const result = await chatWithCharacter({
    characterId: match.character.id,
    scopeKey: `channel:${event.channel_id}`,
    authorId: event.author.id,
    authorName: speakerName,
    content: match.cleanedContent,
    discordMessageId: event.id,
    replyToId: event.referenced_message?.id ?? null,
  });

  if (botToken) {
    const sent = await sendCharacterWebhookMessage({
      channelId: event.channel_id,
      guildId: event.guild_id ?? null,
      characterId: match.character.id,
      username: match.character.name,
      avatarUrl: match.character.avatar_url,
      content: result.reply,
      botToken,
    });

    if (!sent) {
      await sendChannelReplyMessage({
        channelId: event.channel_id,
        content: `**${match.character.name}:** ${result.reply}`,
        replyToMessageId: event.id,
        botToken,
      });
    }
  }

  return {
    handled: true,
    characterName: match.character.name,
    matchType: match.matchType,
    reply: result.reply,
  };
}
