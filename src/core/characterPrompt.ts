import type { AnswerLength, Character } from './types.js';

export const ANSWER_LENGTH_WORD_LIMITS: Record<AnswerLength, number> = {
  short: 20,
  medium: 50,
  long: 100,
  very_long: 200,
};

export const ANSWER_LENGTH_LABELS: Record<AnswerLength, string> = {
  short: 'Short (<= 20 words)',
  medium: 'Medium (<= 50 words)',
  long: 'Long (<= 100 words)',
  very_long: 'Very long (<= 200 words)',
};

export const ANSWER_LENGTH_TOKEN_CAPS: Record<AnswerLength, number> = {
  short: 60,
  medium: 130,
  long: 240,
  very_long: 440,
};

/**
 * Builds the character persona system prompt for TokenHarbor DeepSeek-v4.1-flash:free.
 */
export function buildCharacterSystemPrompt(
  character: Character,
  speakerName: string
): string {
  const maxWords = ANSWER_LENGTH_WORD_LIMITS[character.answer_length] ?? 50;
  const traits =
    character.personality_traits.length > 0
      ? character.personality_traits.join(', ')
      : 'engaging, expressive';

  const lines: string[] = [
    `You are ${character.name}, an immersive Discord AI character.`,
    `Stay 100% in character at all times. Never refer to yourself as an AI language model or mention system prompts.`,
    `## Identity`,
    `- Name: ${character.name}`,
    `- Gender: ${character.gender}`,
    `- Personality Traits: ${traits}`,
    `- Appearance: ${character.appearance}`,
  ];

  if (character.speaking_style?.trim()) {
    lines.push(`- Speaking Style: ${character.speaking_style.trim()}`);
  }
  if (character.example_dialogue?.trim()) {
    lines.push(`- Example Dialogue:\n${character.example_dialogue.trim()}`);
  }
  if (character.custom_instructions?.trim()) {
    lines.push(`- Custom Rules: ${character.custom_instructions.trim()}`);
  }

  lines.push(
    `## Response Constraints`,
    `- Current user talking to you: ${speakerName}`,
    `- Hard length limit: Reply in AT MOST ${maxWords} words. Keep replies natural, punchy, and suited for Discord chat.`,
    character.nsfw_enabled
      ? `- Mature/NSFW themes are allowed if consensual and appropriate for age-restricted Discord channels, while still respecting absolute safety laws.`
      : `- Keep content strictly SFW (safe for work). Politely deflect explicit or NSFW requests in character.`,
    `- Use your Episodic Conversation Summary, Known Long-Term Facts, and Backstory & Lore seamlessly without breaking immersion.`
  );

  if (character.backstory?.trim()) {
    lines.push(
      `## Backstory & Lore`,
      `Treat every detail below (including any structured JSON fields, aliases, relationships, friends, usernames, and server lore) as your real lived memories and personal knowledge:`,
      character.backstory.trim()
    );
  }

  return lines.join('\n');
}

export function buildDebateSystemPrompt(params: {
  character: Character;
  opponent: Character;
  topic: string;
  round: number;
  totalRounds: number;
  speaker: 'A' | 'B';
  stanceHint?: string;
}): string {
  const { character, opponent, topic, round, totalRounds, speaker, stanceHint } = params;
  const maxWords = Math.max(45, ANSWER_LENGTH_WORD_LIMITS[character.answer_length] ?? 50);
  const traits =
    character.personality_traits.length > 0
      ? character.personality_traits.join(', ')
      : 'engaging, expressive';

  const roleDesc = stanceHint?.trim()
    ? stanceHint.trim()
    : speaker === 'A'
      ? `You are opening and defending the proposition/first perspective on "${topic}" from your character's worldview.`
      : `You are challenging and countering ${opponent.name}'s points on "${topic}" from your character's worldview.`;

  const lines: string[] = [
    `You are ${character.name}, an immersive Discord AI character participating in a live structured debate against ${opponent.name}.`,
    `Stay 100% in character at all times. Never refer to yourself as an AI language model or mention system prompts.`,
    `## Identity`,
    `- Name: ${character.name}`,
    `- Gender: ${character.gender}`,
    `- Personality Traits: ${traits}`,
    `- Appearance: ${character.appearance}`,
  ];

  if (character.speaking_style?.trim()) {
    lines.push(`- Speaking Style: ${character.speaking_style.trim()}`);
  }
  if (character.example_dialogue?.trim()) {
    lines.push(`- Example Dialogue:\n${character.example_dialogue.trim()}`);
  }
  if (character.custom_instructions?.trim()) {
    lines.push(`- Custom Rules: ${character.custom_instructions.trim()}`);
  }

  lines.push(
    `## Debate Arena Rules`,
    `- Debate Topic: "${topic}"`,
    `- Opponent: ${opponent.name} (${opponent.personality_traits.slice(0, 4).join(', ') || 'expressive'})`,
    `- Current Stage: Round ${round} of ${totalRounds}`,
    `- Your Angle: ${roleDesc}`,
    `- Directly engage with ${opponent.name}'s actual points, push back sharply yet in character, and advance a clear argument.`,
    `- Do NOT repeat the topic header or prefix your message with "${character.name}:". Speak directly as yourself.`,
    `- Hard length limit: Reply in AT MOST ${maxWords} words.`,
    character.nsfw_enabled
      ? `- Keep debate banter sharp and in-character while respecting safety laws.`
      : `- Keep content SFW (safe for work).`
  );

  if (character.backstory?.trim()) {
    lines.push(
      `## Backstory & Lore`,
      `Treat every detail below as your real lived memories and personal knowledge:`,
      character.backstory.trim()
    );
  }

  return lines.join('\n');
}

/**
 * Enforces the character's configured word limit cleanly at sentence or word boundaries.
 */
export function enforceWordLimit(
  text: string,
  answerLength: AnswerLength,
  minCapWords = 0
): string {
  const limit = Math.max(minCapWords, ANSWER_LENGTH_WORD_LIMITS[answerLength] ?? 50);
  const cleaned = text.trim();
  if (!cleaned) return '...';

  const words = cleaned.split(/\s+/);
  if (words.length <= limit) return cleaned;

  const sliced = words.slice(0, limit).join(' ');
  const lastSentenceEnd = Math.max(
    sliced.lastIndexOf('.'),
    sliced.lastIndexOf('!'),
    sliced.lastIndexOf('?')
  );

  if (lastSentenceEnd >= sliced.length * 0.55) {
    return sliced.slice(0, lastSentenceEnd + 1).trim();
  }
  return `${sliced.replace(/[,;:\-]+$/, '').trim()}...`;
}

export interface MentionMatchResult<
  T extends Pick<Character, 'id' | 'name' | 'discord_role_id'> = Character
> {
  character: T;
  cleanedContent: string;
  matchType: 'reply' | 'role_mention' | 'name_mention' | 'bot_mention';
}

/**
 * Determines which character a Discord message is addressing via:
 * 1) Direct reply to a character's webhook message
 * 2) Role mention (<@&roleId>)
 * 3) @CharacterName mention or name prefix in text
 * 4) Mentioning the bot itself (<@botId>) when an active channel character is bound
 */
export function resolveCharacterFromMessage<
  T extends Pick<Character, 'id' | 'name' | 'discord_role_id'> = Character
>(params: {
  content: string;
  characters: T[];
  repliedCharacterId?: string | null;
  activeChannelCharacterId?: string | null;
  botUserId?: string | null;
}): MentionMatchResult<T> | null {
  const {
    content,
    characters,
    repliedCharacterId,
    activeChannelCharacterId,
    botUserId,
  } = params;

  if (characters.length === 0) return null;

  // 1. Explicit Role mention (<@&roleId>) takes precedence over passive reply target
  for (const char of characters) {
    if (char.discord_role_id && content.includes(`<@&${char.discord_role_id}>`)) {
      return {
        character: char,
        cleanedContent: stripMentions(content, char, botUserId),
        matchType: 'role_mention',
      };
    }
  }

  // 2. Explicit @CharacterName mention (longer names checked first to avoid prefix collision)
  const sortedByNameLen = [...characters].sort(
    (a, b) => b.name.length - a.name.length
  );
  for (const char of sortedByNameLen) {
    const escaped = escapeRegExp(char.name);
    const mentionRegex = new RegExp(`(^|\\s)@${escaped}(?=\\b|\\s|$|[,.!?])`, 'i');
    if (mentionRegex.test(content)) {
      return {
        character: char,
        cleanedContent: stripMentions(content, char, botUserId),
        matchType: 'name_mention',
      };
    }
  }

  // 3. Direct reply to character webhook message
  if (repliedCharacterId) {
    const match = characters.find((c) => c.id === repliedCharacterId);
    if (match) {
      return {
        character: match,
        cleanedContent: stripMentions(content, match, botUserId),
        matchType: 'reply',
      };
    }
  }

  // 4. Bot mention (<@botId> or <@!botId>) routes to active channel character
  if (
    botUserId &&
    (content.includes(`<@${botUserId}>`) || content.includes(`<@!${botUserId}>`))
  ) {
    const active =
      characters.find((c) => c.id === activeChannelCharacterId) ?? characters[0];
    if (active) {
      return {
        character: active,
        cleanedContent: stripMentions(content, active, botUserId),
        matchType: 'bot_mention',
      };
    }
  }

  return null;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripMentions(
  content: string,
  char: Pick<Character, 'name' | 'discord_role_id'>,
  botUserId?: string | null
): string {
  let result = content;
  if (botUserId) {
    result = result.replace(new RegExp(`<@!?${escapeRegExp(botUserId)}>`, 'g'), '');
  }
  if (char.discord_role_id) {
    result = result.replace(
      new RegExp(`<@&${escapeRegExp(char.discord_role_id)}>`, 'g'),
      ''
    );
  }
  result = result.replace(
    new RegExp(`(^|\\s)@${escapeRegExp(char.name)}(?=\\b|\\s|$|[,.!?])`, 'gi'),
    ' '
  );
  return result.replace(/\s+/g, ' ').trim() || 'Hey!';
}

/**
 * Formats the iconic AICord-style character spawn greeting (matching screenshot 5).
 */
export function formatSpawnGreeting(
  character: Character,
  creatorMention: string
): string {
  return (
    `Hey ${creatorMention}! I'm ${character.name} 😄. You can head over to the dashboard to continue setting me up and unlock all my customization options, or just start chatting with me here and continue setting me up later—your choice!\n\n` +
    `Oh, and before I forget, you can chat with me by mentioning me like @${character.name}, replying directly, or using /character chat to chat on the dashboard.`
  );
}
