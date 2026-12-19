import crypto from 'node:crypto';
import {
  DISCORD_INTERACTION_TYPE,
  DISCORD_MESSAGE_FLAG_EPHEMERAL,
  DISCORD_RESPONSE_TYPE,
} from '../core/discordCrypto.js';
import { ANSWER_LENGTH_LABELS, formatSpawnGreeting } from '../core/characterPrompt.js';
import type { AnswerLength, Character, CharacterGender, DebateTurn } from '../core/types.js';
import {
  appendActivityLog,
  clearCharacterMemory,
  createCharacter,
  createCharacterDraft,
  deleteCharacter,
  deleteCharacterDraft,
  deleteDebateCheckpoint,
  findCharacterByName,
  finishDebateSession,
  getActiveDebateSession,
  getAppSettings,
  getChannelWebhook,
  getCharacter,
  getCharacterDraft,
  getDebateCheckpoint,
  getWebhookMessageCharacter,
  listCharacters,
  requestDebateHalt,
  saveDebateCheckpoint,
  updateCharacter,
} from './db.js';
import {
  buildCharacterMessageComponents,
  createMentionableCharacterRole,
  deleteDiscordRole,
  deleteOriginalInteractionResponse,
  editOriginalInteractionResponse,
  ensureMentionableCharacterRole,
  getPublicAppBaseUrl,
  sendChannelReplyMessage,
  sendCharacterWebhookMessage,
  triggerChannelTyping,
} from './discordRest.js';
import { clampDebateRounds, runCharacterDebate } from './debateService.js';
import { chatWithCharacter, getMemorySnapshot } from './memoryService.js';

interface DiscordModalNode {
  type?: number;
  custom_id?: string;
  value?: string;
  values?: string[];
  component?: DiscordModalNode;
  components?: DiscordModalNode[];
}

export interface DiscordInteractionPayload {
  id: string;
  application_id?: string;
  type: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  member?: { user?: { id: string; username: string; global_name?: string } };
  user?: { id: string; username: string; global_name?: string };
  data?: {
    id?: string;
    name?: string;
    type?: number;
    target_id?: string;
    custom_id?: string;
    options?: Array<{
      name: string;
      type: number;
      value?: string | number | boolean;
      focused?: boolean;
      options?: Array<{
        name: string;
        type: number;
        value?: string | number | boolean;
        focused?: boolean;
      }>;
    }>;
    components?: DiscordModalNode[];
    resolved?: {
      attachments?: Record<string, { id: string; url: string; filename?: string }>;
      messages?: Record<
        string,
        {
          id: string;
          content?: string;
          webhook_id?: string;
          author?: { id: string; username: string; bot?: boolean };
        }
      >;
    };
  };
}

/**
 * Extracts field values from both Discord Type 18 (Label) and Type 1 (ActionRow) modals.
 */
export function extractModalValues(
  components: DiscordModalNode[] | undefined,
  resolvedAttachments?: Record<string, { id: string; url: string }>
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!components) return out;

  const visit = (node: DiscordModalNode) => {
    if (node.custom_id) {
      if (typeof node.value === 'string') {
        out[node.custom_id] = node.value;
      } else if (Array.isArray(node.values) && node.values.length > 0) {
        // FileUpload returns attachment IDs in `values`; StringSelect returns option value(s)
        const firstVal = node.values[0];
        if (resolvedAttachments && resolvedAttachments[firstVal]) {
          out[node.custom_id] = resolvedAttachments[firstVal].url;
        } else {
          out[node.custom_id] = firstVal;
        }
      }
    }
    if (node.component) visit(node.component);
    if (Array.isArray(node.components)) {
      for (const child of node.components) visit(child);
    }
  };

  for (const root of components) visit(root);
  return out;
}

function getDashboardUrl(characterId?: string): string {
  const base = getPublicAppBaseUrl() || 'https://harborcord.vercel.app';
  return characterId ? `${base}/?character=${characterId}` : base;
}

async function cacheDiscordAvatarUrl(url: string | null): Promise<string | null> {
  if (!url || !/^https?:\/\//i.test(url)) return url;
  // Ephemeral Discord modal FileUpload attachments expire after ~24h; inline small images into DB
  if (!/discordapp\.(com|net)/i.test(url)) return url;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return url;
    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!/^image\/(png|jpeg|jpg|webp|gif)$/.test(contentType)) return url;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > 250_000) return url;
    const mime = contentType === 'image/jpg' ? 'image/jpeg' : contentType;
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return url;
  }
}

function buildPage1Modal() {
  return {
    type: DISCORD_RESPONSE_TYPE.MODAL,
    data: {
      custom_id: 'char_create_page1',
      title: 'Create an AI character',
      components: [
        {
          type: 18,
          label: 'Profile picture',
          description: 'Upload an avatar image (optional, under 20 MB)',
          component: {
            type: 19,
            custom_id: 'avatar_upload',
            min_values: 0,
            max_values: 1,
            required: false,
            file_types: ['image'],
          },
        },
        {
          type: 18,
          label: 'Character name',
          component: {
            type: 4,
            custom_id: 'character_name',
            style: 1,
            placeholder: 'E.g.: John, Sarah, etc.',
            required: true,
            min_length: 1,
            max_length: 60,
          },
        },
        {
          type: 18,
          label: 'Personality traits',
          component: {
            type: 4,
            custom_id: 'personality_traits',
            style: 1,
            placeholder: 'Separated with commas (e.g.: kind, helpful, flirty)',
            required: true,
            min_length: 2,
            max_length: 4000,
          },
        },
        {
          type: 18,
          label: 'Gender',
          component: {
            type: 3,
            custom_id: 'gender',
            placeholder: 'Make a selection',
            required: true,
            options: [
              { label: 'Male', value: 'Male' },
              { label: 'Female', value: 'Female' },
              { label: 'Non-binary', value: 'Non-binary' },
              { label: 'Other', value: 'Other' },
            ],
          },
        },
        {
          type: 18,
          label: 'Appearance',
          component: {
            type: 4,
            custom_id: 'appearance',
            style: 2,
            placeholder: "Describe the character's appearance",
            required: true,
            min_length: 4,
            max_length: 4000,
          },
        },
      ],
    },
  };
}

function buildPage2Modal(draftId: string) {
  return {
    type: DISCORD_RESPONSE_TYPE.MODAL,
    data: {
      custom_id: `char_create_page2:${draftId}`,
      title: 'Create an AI character',
      components: [
        {
          type: 18,
          label: 'Short backstory',
          component: {
            type: 4,
            custom_id: 'backstory',
            style: 2,
            placeholder: 'Who is this character? (E.g.: He is the leader of the Soviet Union)',
            required: true,
            min_length: 5,
            max_length: 4000,
          },
        },
        {
          type: 18,
          label: 'Answer length',
          component: {
            type: 3,
            custom_id: 'answer_length',
            placeholder: 'Make a selection',
            required: true,
            options: [
              { label: 'Short (<= 20 words)', value: 'short' },
              { label: 'Medium (<= 50 words)', value: 'medium' },
              { label: 'Long (<= 100 words)', value: 'long' },
              { label: 'Very long (<= 200 words)', value: 'very_long' },
            ],
          },
        },
        {
          type: 18,
          label: 'NSFW content',
          component: {
            type: 21,
            custom_id: 'nsfw_content',
            required: true,
            options: [
              { label: 'Yes', value: 'yes' },
              { label: 'No', value: 'no', default: true },
            ],
          },
        },
      ],
    },
  };
}

function buildEditPage1Modal(char: Character) {
  const traitsValue = char.personality_traits.join(', ').slice(0, 4000);
  const appearanceValue = char.appearance.trim().slice(0, 4000);
  const nameValue = char.name.trim().slice(0, 60);

  return {
    type: DISCORD_RESPONSE_TYPE.MODAL,
    data: {
      custom_id: `char_edit_page1:${char.id}`,
      title: `Edit ${char.name}`.slice(0, 45),
      components: [
        {
          type: 18,
          label: 'Profile picture (optional)',
          description: 'Upload a new image to replace avatar, or leave blank to keep current',
          component: {
            type: 19,
            custom_id: 'avatar_upload',
            min_values: 0,
            max_values: 1,
            required: false,
            file_types: ['image'],
          },
        },
        {
          type: 18,
          label: 'Character name',
          component: {
            type: 4,
            custom_id: 'character_name',
            style: 1,
            ...(nameValue.length >= 1 ? { value: nameValue } : {}),
            required: true,
            min_length: 1,
            max_length: 60,
          },
        },
        {
          type: 18,
          label: 'Personality traits',
          component: {
            type: 4,
            custom_id: 'personality_traits',
            style: 1,
            placeholder: 'Separated with commas (e.g.: kind, helpful, tactical)',
            ...(traitsValue.length >= 2 ? { value: traitsValue } : {}),
            required: true,
            min_length: 2,
            max_length: 4000,
          },
        },
        {
          type: 18,
          label: 'Gender',
          component: {
            type: 3,
            custom_id: 'gender',
            placeholder: 'Make a selection',
            required: true,
            options: [
              { label: 'Male', value: 'Male', default: char.gender === 'Male' },
              { label: 'Female', value: 'Female', default: char.gender === 'Female' },
              { label: 'Non-binary', value: 'Non-binary', default: char.gender === 'Non-binary' },
              { label: 'Other', value: 'Other', default: char.gender === 'Other' },
            ],
          },
        },
        {
          type: 18,
          label: 'Appearance',
          component: {
            type: 4,
            custom_id: 'appearance',
            style: 2,
            ...(appearanceValue.length >= 4 ? { value: appearanceValue } : {}),
            required: true,
            min_length: 4,
            max_length: 4000,
          },
        },
      ],
    },
  };
}

function buildEditPage2Modal(draftId: string, char: Character) {
  const backstoryValue = char.backstory.trim().slice(0, 4000);
  const speakingStyleValue = (char.speaking_style || '').trim().slice(0, 4000);
  const instructionsValue = (char.custom_instructions || '').trim().slice(0, 4000);

  return {
    type: DISCORD_RESPONSE_TYPE.MODAL,
    data: {
      custom_id: `char_edit_page2:${draftId}:${char.id}`,
      title: `Edit ${char.name} (Step 2)`.slice(0, 45),
      components: [
        {
          type: 18,
          label: 'Short backstory',
          component: {
            type: 4,
            custom_id: 'backstory',
            style: 2,
            ...(backstoryValue.length >= 5 ? { value: backstoryValue } : {}),
            required: true,
            min_length: 5,
            max_length: 4000,
          },
        },
        {
          type: 18,
          label: 'Speaking style (optional)',
          component: {
            type: 4,
            custom_id: 'speaking_style',
            style: 1,
            placeholder: 'How do they talk? Tone, cadence, quirks...',
            ...(speakingStyleValue ? { value: speakingStyleValue } : {}),
            required: false,
            max_length: 4000,
          },
        },
        {
          type: 18,
          label: 'Custom instructions (optional)',
          component: {
            type: 4,
            custom_id: 'custom_instructions',
            style: 2,
            placeholder: 'Extra behavior rules or persona reminders...',
            ...(instructionsValue ? { value: instructionsValue } : {}),
            required: false,
            max_length: 4000,
          },
        },
        {
          type: 18,
          label: 'Answer length',
          component: {
            type: 3,
            custom_id: 'answer_length',
            placeholder: 'Make a selection',
            required: true,
            options: [
              {
                label: 'Short (<= 20 words)',
                value: 'short',
                default: char.answer_length === 'short',
              },
              {
                label: 'Medium (<= 50 words)',
                value: 'medium',
                default: char.answer_length === 'medium',
              },
              {
                label: 'Long (<= 100 words)',
                value: 'long',
                default: char.answer_length === 'long',
              },
              {
                label: 'Very long (<= 200 words)',
                value: 'very_long',
                default: char.answer_length === 'very_long',
              },
            ],
          },
        },
        {
          type: 18,
          label: 'NSFW content',
          component: {
            type: 21,
            custom_id: 'nsfw_content',
            required: true,
            options: [
              { label: 'Yes', value: 'yes', default: char.nsfw_enabled === true },
              { label: 'No', value: 'no', default: char.nsfw_enabled !== true },
            ],
          },
        },
      ],
    },
  };
}

function buildReplyModal(characterId: string, characterName: string) {
  return {
    type: DISCORD_RESPONSE_TYPE.MODAL,
    data: {
      custom_id: `char_reply_submit:${characterId}`,
      title: `Talk to ${characterName}`.slice(0, 45),
      components: [
        {
          type: 18,
          label: `Message for ${characterName}`.slice(0, 45),
          component: {
            type: 4,
            custom_id: 'reply_message',
            style: 2,
            placeholder: `Say something to ${characterName}...`.slice(0, 100),
            required: true,
            min_length: 1,
            max_length: 1200,
          },
        },
      ],
    },
  };
}

async function resolveActiveOrNamedCharacter(params: {
  name?: string | null;
  guildId: string | null;
  channelId: string;
}): Promise<Character | null> {
  const cleaned = (params.name || '').trim();
  if (cleaned) {
    return findCharacterByName(cleaned, params.guildId);
  }
  const hook = params.channelId !== 'dm' ? await getChannelWebhook(params.channelId) : null;
  if (hook?.active_character_id) {
    const active = await getCharacter(hook.active_character_id);
    if (active) return active;
  }
  const all = await listCharacters(params.guildId);
  return all[0] ?? null;
}

async function runCharacterReplyInteraction(params: {
  interaction: DiscordInteractionPayload;
  char: Character;
  channelId: string;
  guildId: string | null;
  userId: string;
  username: string;
  userMessage: string;
  quoteUserMessage?: boolean;
  scheduleBackground?: (task: Promise<void>) => void;
}): Promise<Record<string, unknown>> {
  const {
    interaction,
    char,
    channelId,
    guildId,
    userId,
    username,
    userMessage,
    quoteUserMessage = false,
    scheduleBackground,
  } = params;
  const appId = interaction.application_id || process.env.DISCORD_APPLICATION_ID || '';

  const deliverReply = async (replyText: string) => {
    const botToken = process.env.DISCORD_BOT_TOKEN;
    const formattedContent = quoteUserMessage
      ? `> *${username}: ${userMessage.replace(/\s+/g, ' ').slice(0, 120)}*\n${replyText}`
      : replyText;

    if (botToken && channelId !== 'dm') {
      const sent = await sendCharacterWebhookMessage({
        channelId,
        guildId,
        characterId: char.id,
        username: char.name,
        avatarUrl: char.avatar_url,
        avatarVersion: char.updated_at,
        content: formattedContent,
        botToken,
      });
      if (sent && appId) {
        await deleteOriginalInteractionResponse({
          applicationId: appId,
          interactionToken: interaction.token,
        });
        return;
      }
    }

    if (appId) {
      await editOriginalInteractionResponse({
        applicationId: appId,
        interactionToken: interaction.token,
        content: `**${char.name}:** ${replyText}`,
      });
    }
  };

  if (scheduleBackground) {
    const backgroundTask = (async () => {
      const startedAt = Date.now();
      const botToken = process.env.DISCORD_BOT_TOKEN;
      if (botToken && channelId !== 'dm') {
        void triggerChannelTyping(channelId, botToken);
      }
      try {
        const res = await chatWithCharacter({
          characterId: char.id,
          scopeKey: `channel:${channelId}`,
          authorId: userId,
          authorName: username,
          content: userMessage,
          skipSnapshot: true,
          scheduleBackground,
          onReplyReady: async ({ reply }) => {
            await deliverReply(reply);
          },
        });
        await appendActivityLog({
          level: 'info',
          source: 'interaction',
          title: `Slash/Modal reply as ${char.name}`,
          detail: `${username}: "${userMessage.slice(0, 90)}" → "${res.reply.slice(0, 120)}"`,
          channel_id: channelId,
          character_name: char.name,
          latency_ms: Date.now() - startedAt,
        });
      } catch (err) {
        const msg = (err as Error).message || 'Unknown error';
        await appendActivityLog({
          level: 'error',
          source: /tokenharbor|electronhub|empty completion|aborted|429|timeout/i.test(msg)
            ? 'tokenharbor'
            : 'interaction',
          title: `Slash/Modal reply failed (${char.name})`,
          detail: msg,
          channel_id: channelId,
          character_name: char.name,
          latency_ms: Date.now() - startedAt,
        });
        if (appId) {
          await editOriginalInteractionResponse({
            applicationId: appId,
            interactionToken: interaction.token,
            content: `Could not reach **${char.name}**: ${msg}`,
          });
        }
      }
    })();

    scheduleBackground(backgroundTask);
    return {
      type: DISCORD_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
      data: { flags: DISCORD_MESSAGE_FLAG_EPHEMERAL },
    };
  }

  const result = await chatWithCharacter({
    characterId: char.id,
    scopeKey: `channel:${channelId}`,
    authorId: userId,
    authorName: username,
    content: userMessage,
    skipSnapshot: true,
  });

  const botToken = process.env.DISCORD_BOT_TOKEN;
  if (botToken && channelId !== 'dm') {
    await sendCharacterWebhookMessage({
      channelId,
      guildId,
      characterId: char.id,
      username: char.name,
      avatarUrl: char.avatar_url,
      avatarVersion: char.updated_at,
      content: quoteUserMessage
        ? `> *${username}: ${userMessage.slice(0, 120)}*\n${result.reply}`
        : result.reply,
      botToken,
    });
    return {
      type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        content: `Sent to **${char.name}** (${result.latencyMs}ms).`,
        flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
      },
    };
  }

  return {
    type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content: `**${char.name}:** ${result.reply}`,
    },
  };
}

const EPHEMERAL_CONTINUATION_SECRET = crypto.randomBytes(24).toString('hex');

function getContinuationSecret(): string {
  return (
    (process.env.SESSION_SECRET || '').trim() ||
    (process.env.GATEWAY_RELAY_SECRET || '').trim() ||
    (process.env.DISCORD_PUBLIC_KEY || '').trim() ||
    (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim() ||
    EPHEMERAL_CONTINUATION_SECRET
  );
}

export function signDebateContinuation(debateId: string, ts: number): string {
  return crypto
    .createHmac('sha256', getContinuationSecret())
    .update(`${debateId}:${ts}`)
    .digest('hex');
}

export function verifyDebateContinuation(debateId: string, ts: number, sig: string): boolean {
  if (!debateId || !Number.isFinite(ts) || !sig) return false;
  if (Math.abs(Date.now() - ts) > 10 * 60 * 1000) return false;
  const expected = signDebateContinuation(debateId, ts);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const DEFAULT_SERVERLESS_CHUNK_MS = 180_000;

async function deliverDiscordDebateChunk(params: {
  debateId?: string;
  charA: Character;
  charB: Character;
  topic: string;
  rounds: number;
  scopeKey: string;
  channelId: string;
  guildId: string | null;
  username: string;
  appId?: string;
  interactionToken?: string;
  startedAtMs: number;
  maxChunkDurationMs?: number;
  resumeFrom?: {
    nextRound: number;
    nextSpeaker: 'A' | 'B';
    priorTurns: DebateTurn[];
    priorTotalTokens: number;
    priorStartedAtMs: number;
  } | null;
  continueDispatcher?: (debateId: string) => Promise<void>;
}): Promise<void> {
  const {
    charA,
    charB,
    topic,
    rounds,
    scopeKey,
    channelId,
    guildId,
    username,
    appId,
    interactionToken,
    startedAtMs,
  } = params;
  const botToken = process.env.DISCORD_BOT_TOKEN;
  const debateId = params.debateId || crypto.randomUUID();
  const isInitial = !params.resumeFrom;

  try {
    if (isInitial) {
      await appendActivityLog({
        level: 'info',
        source: 'interaction',
        title: `Debate started: ${charA.name} vs ${charB.name}`,
        detail: `Topic: "${topic}" (${rounds} rounds) · Initiated by ${username}`,
        channel_id: channelId,
        character_name: `${charA.name} vs ${charB.name}`,
      });

      if (botToken && channelId !== 'dm') {
        await sendChannelReplyMessage({
          channelId,
          content:
            `🎙️ **Character Debate** — **${charA.name}** vs **${charB.name}**\n` +
            `**Topic:** ${topic}\n` +
            `*${rounds} round${rounds === 1 ? '' : 's'} · Started by ${username} · Use \`/halt\` to stop early*`,
          botToken,
        });
        void triggerChannelTyping(channelId, botToken);
      }
    } else if (botToken && channelId !== 'dm') {
      void triggerChannelTyping(channelId, botToken);
    }

    const effectiveChunkMs =
      typeof params.maxChunkDurationMs === 'number'
        ? params.maxChunkDurationMs
        : channelId !== 'dm'
          ? DEFAULT_SERVERLESS_CHUNK_MS
          : 0;

    const result = await runCharacterDebate({
      debateId,
      characterAId: charA.id,
      characterBId: charB.id,
      topic,
      rounds,
      scopeKey,
      channelId: channelId === 'dm' ? null : channelId,
      maxChunkDurationMs: effectiveChunkMs,
      resumeFrom: params.resumeFrom ?? null,
      onTurnReady: async (turn) => {
        if (!botToken || channelId === 'dm') return;
        const turnChar = turn.speaker === 'A' ? charA : charB;
        const formatted = `*[Round ${turn.round}/${rounds}]*\n${turn.content}`;
        const sent = await sendCharacterWebhookMessage({
          channelId,
          guildId,
          characterId: turnChar.id,
          username: turnChar.name,
          avatarUrl: turnChar.avatar_url,
          avatarVersion: turnChar.updated_at,
          content: formatted,
          botToken,
        });
        if (!sent) {
          await sendChannelReplyMessage({
            channelId,
            content: `**${turnChar.name}** *[Round ${turn.round}/${rounds}]*:\n${turn.content}`,
            botToken,
          });
        }
        if (turn.round < rounds || turn.speaker === 'A') {
          void triggerChannelTyping(channelId, botToken);
        }
      },
    });

    if (result.pausedForContinuation && result.nextRound && result.nextSpeaker) {
      await saveDebateCheckpoint({
        debateId: result.id,
        characterAId: charA.id,
        characterBId: charB.id,
        topic,
        totalRounds: rounds,
        scopeKey,
        channelId: channelId === 'dm' ? null : channelId,
        guildId: guildId ?? undefined,
        nextRound: result.nextRound,
        nextSpeaker: result.nextSpeaker,
        recentTurns: result.turns.slice(-24),
        totalTokens: result.totalTokens,
        turnsCompleted: result.turns.length,
        startedAtMs,
        updatedAt: new Date().toISOString(),
      });

      try {
        if (params.continueDispatcher) {
          await params.continueDispatcher(result.id);
        } else {
          const baseUrl = getPublicAppBaseUrl();
          if (!baseUrl) {
            throw new Error(
              'Public APP_URL is not configured (set APP_URL in env or Web Settings) so the next worker chunk cannot be triggered.'
            );
          }
          const ts = Date.now();
          const sig = signDebateContinuation(result.id, ts);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 12_000);
          try {
            const handoffRes = await fetch(`${baseUrl}/api/discord/debate-continue`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ debateId: result.id, ts, sig }),
              signal: controller.signal,
            });
            if (!handoffRes.ok) {
              const errText = await handoffRes.text().catch(() => '');
              throw new Error(`HTTP ${handoffRes.status}${errText ? `: ${errText.slice(0, 120)}` : ''}`);
            }
          } finally {
            clearTimeout(timer);
          }
        }

        await appendActivityLog({
          level: 'info',
          source: 'system',
          title: `Debate handoff (${charA.name} vs ${charB.name})`,
          detail: `Paused cleanly at Round ${result.nextRound}/${rounds} (${result.turns.length} turns) and handed off to a fresh worker.`,
          channel_id: channelId,
          character_name: `${charA.name} vs ${charB.name}`,
          latency_ms: Date.now() - startedAtMs,
        });
      } catch (handoffErr) {
        const handoffMsg = (handoffErr as Error).message || 'Unknown handoff failure';
        await finishDebateSession(
          result.id,
          'halted',
          `Continuation handoff failed (${handoffMsg.slice(0, 80)})`
        );
        await deleteDebateCheckpoint(result.id).catch(() => {});
        await appendActivityLog({
          level: 'error',
          source: 'system',
          title: `Debate continuation failed (${charA.name} vs ${charB.name})`,
          detail: `Stopped at Round ${result.nextRound}/${rounds} (${result.turns.length} turns): ${handoffMsg}`,
          channel_id: channelId,
          character_name: `${charA.name} vs ${charB.name}`,
          latency_ms: Date.now() - startedAtMs,
        });
        if (botToken && channelId !== 'dm') {
          await sendChannelReplyMessage({
            channelId,
            content:
              `⚠️ **Debate Stopped at Round ${result.nextRound}/${rounds}** — **${charA.name}** vs **${charB.name}** reached the worker time budget and continuation handoff failed (${handoffMsg}).`,
            botToken,
          });
        }
      }
      return;
    }

    await deleteDebateCheckpoint(result.id).catch(() => {});

    if (botToken && channelId !== 'dm') {
      const summaryBanner = result.halted
        ? `🛑 **Debate Halted** — **${charA.name}** vs **${charB.name}** stopped by **${result.haltedBy || 'Moderator'}** (${result.turns.length} turn${result.turns.length === 1 ? '' : 's'} completed · ${result.totalLatencyMs}ms).`
        : `🏁 **Debate Concluded** — **${charA.name}** vs **${charB.name}** (${result.turns.length} turns · ${result.totalLatencyMs}ms).`;
      await sendChannelReplyMessage({
        channelId,
        content: summaryBanner,
        botToken,
      });
      if (isInitial && appId && interactionToken) {
        await deleteOriginalInteractionResponse({
          applicationId: appId,
          interactionToken,
        });
      }
    } else if (isInitial && appId && interactionToken) {
      const transcript = result.turns
        .map((t) => `**${t.character_name} (R${t.round}):** ${t.content}`)
        .join('\n\n');
      await editOriginalInteractionResponse({
        applicationId: appId,
        interactionToken,
        content: `🎙️ **${charA.name} vs ${charB.name}** — *${topic}*\n\n${transcript}`.slice(
          0,
          2000
        ),
      });
    }

    await appendActivityLog({
      level: 'info',
      source: 'interaction',
      title: `Debate ${result.halted ? 'halted' : 'completed'}: ${charA.name} vs ${charB.name}`,
      detail: `Topic: "${topic}" (${rounds} rounds, ${result.turns.length} turns)`,
      channel_id: channelId,
      character_name: `${charA.name} vs ${charB.name}`,
      latency_ms: Date.now() - startedAtMs,
    });
  } catch (err) {
    const msg = (err as Error).message || 'Unknown error';
    await deleteDebateCheckpoint(debateId).catch(() => {});
    await appendActivityLog({
      level: 'error',
      source: /tokenharbor|electronhub|empty completion|aborted|429|timeout/i.test(msg)
        ? 'tokenharbor'
        : 'interaction',
      title: `Debate failed (${charA.name} vs ${charB.name})`,
      detail: msg,
      channel_id: channelId,
      character_name: `${charA.name} vs ${charB.name}`,
      latency_ms: Date.now() - startedAtMs,
    });
    if (botToken && channelId !== 'dm') {
      await sendChannelReplyMessage({
        channelId,
        content: `⚠️ **Debate Interrupted** — **${charA.name}** vs **${charB.name}** stopped due to an error: ${msg}`,
        botToken,
      });
    } else if (isInitial && appId && interactionToken) {
      await editOriginalInteractionResponse({
        applicationId: appId,
        interactionToken,
        content: `Debate failed: ${msg}`,
      });
    }
  }
}

export async function resumeDiscordDebateChunk(
  debateId: string,
  options?: {
    maxChunkDurationMs?: number;
    continueDispatcher?: (nextDebateId: string) => Promise<void>;
  }
): Promise<{ resumed: boolean; reason?: string }> {
  const checkpoint = await getDebateCheckpoint(debateId);
  if (!checkpoint) {
    return { resumed: false, reason: 'Checkpoint not found.' };
  }

  const [charA, charB] = await Promise.all([
    getCharacter(checkpoint.characterAId),
    getCharacter(checkpoint.characterBId),
  ]);
  if (!charA || !charB) {
    await finishDebateSession(debateId, 'halted', 'Character missing on resume');
    await deleteDebateCheckpoint(debateId).catch(() => {});
    return { resumed: false, reason: 'Debate characters no longer exist.' };
  }

  await deliverDiscordDebateChunk({
    debateId: checkpoint.debateId,
    charA,
    charB,
    topic: checkpoint.topic,
    rounds: checkpoint.totalRounds,
    scopeKey: checkpoint.scopeKey,
    channelId: checkpoint.channelId ?? 'dm',
    guildId: checkpoint.guildId ?? null,
    username: 'Continuation Worker',
    startedAtMs: checkpoint.startedAtMs,
    maxChunkDurationMs: options?.maxChunkDurationMs,
    continueDispatcher: options?.continueDispatcher,
    resumeFrom: {
      nextRound: checkpoint.nextRound,
      nextSpeaker: checkpoint.nextSpeaker,
      priorTurns: checkpoint.recentTurns,
      priorTotalTokens: checkpoint.totalTokens,
      priorStartedAtMs: checkpoint.startedAtMs,
    },
  });

  return { resumed: true };
}

export async function handleDiscordInteraction(
  interaction: DiscordInteractionPayload,
  options?: {
    scheduleBackground?: (task: Promise<void>) => void;
    maxDebateChunkDurationMs?: number;
    debateContinueDispatcher?: (debateId: string) => Promise<void>;
  }
): Promise<Record<string, unknown>> {
  // 1. PING
  if (interaction.type === DISCORD_INTERACTION_TYPE.PING) {
    return { type: DISCORD_RESPONSE_TYPE.PONG };
  }

  const actor = interaction.member?.user ?? interaction.user;
  const userId = actor?.id ?? 'unknown-user';
  const username = actor?.global_name || actor?.username || 'User';
  const guildId = interaction.guild_id ?? null;
  const channelId = interaction.channel_id ?? 'dm';

  // 2. Slash Command Autocomplete (/character ... name & /talk character)
  if (interaction.type === DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE) {
    const topOpts = interaction.data?.options ?? [];
    const sub = topOpts.find((o) => o.type === 1);
    const activeOpts = sub?.options ?? topOpts;
    const focused = activeOpts.find((o) => o.focused);
    const query = String(focused?.value ?? '').trim().toLowerCase();

    const chars = await listCharacters(guildId);
    const ownedOnly =
      interaction.data?.name === 'character' &&
      (sub?.name === 'edit' || sub?.name === 'delete');
    const filtered = chars
      .filter((c) => (!ownedOnly || c.creator_user_id === userId))
      .filter((c) => !query || c.name.toLowerCase().includes(query))
      .slice(0, 25)
      .map((c) => ({
        name: `${c.name} (${c.gender}, ${c.answer_length})`.slice(0, 100),
        value: c.name.slice(0, 100),
      }));

    return {
      type: DISCORD_RESPONSE_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
      data: { choices: filtered },
    };
  }

  // 3. Slash Commands (/character ..., /talk) & Message Context Menu ("Reply to Character")
  if (interaction.type === DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND) {
    const commandName = interaction.data?.name;

    // 3a. Message Context Menu: Apps -> Reply to Character (type 3)
    if (interaction.data?.type === 3 || commandName === 'Reply to Character') {
      const targetId = interaction.data?.target_id;
      const targetMsg = targetId ? interaction.data?.resolved?.messages?.[targetId] : undefined;
      let targetChar: Character | null = null;

      if (targetId) {
        const mappedId = await getWebhookMessageCharacter(targetId);
        if (mappedId) {
          targetChar = await getCharacter(mappedId);
        }
      }
      if (!targetChar && targetMsg?.author?.username) {
        targetChar = await findCharacterByName(targetMsg.author.username, guildId);
      }
      if (!targetChar) {
        targetChar = await resolveActiveOrNamedCharacter({ guildId, channelId });
      }
      if (!targetChar) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'No character found yet. Create one with `/character create`!',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      return buildReplyModal(targetChar.id, targetChar.name);
    }

    // 3b. Top-level /talk command (fastest 1-step chat on pure Vercel)
    if (commandName === 'talk') {
      const opts = Object.fromEntries(
        (interaction.data?.options ?? []).map((o) => [o.name, String(o.value ?? '')])
      );
      const userMessage = (opts.message || '').trim();
      if (!userMessage) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'Please provide a message to send.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const char = await resolveActiveOrNamedCharacter({
        name: opts.character,
        guildId,
        channelId,
      });
      if (!char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: opts.character
              ? `Character "${opts.character}" not found. Try \`/character list\`.`
              : 'No character found yet. Create one with `/character create`!',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const settings = await getAppSettings();
      return runCharacterReplyInteraction({
        interaction,
        char,
        channelId,
        guildId,
        userId,
        username,
        userMessage,
        quoteUserMessage: settings.quoteSlashTalkPrompt,
        scheduleBackground: options?.scheduleBackground,
      });
    }

    // 3b-bis. Top-level /halt command (stops any active debate in this channel)
    if (commandName === 'halt') {
      const scopeKey = `channel:${channelId}`;
      const haltedSessions = await requestDebateHalt({
        channelId: channelId === 'dm' ? null : channelId,
        scopeKey,
        haltedBy: username,
      });

      if (haltedSessions.length === 0) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'No active debate is currently running in this channel.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const first = haltedSessions[0];
      await appendActivityLog({
        level: 'info',
        source: 'interaction',
        title: `Debate halted by ${username}`,
        detail: `Stopped ${first.character_a_name} vs ${first.character_b_name} at round ${first.current_round}/${first.total_rounds}`,
        channel_id: channelId,
        character_name: `${first.character_a_name} vs ${first.character_b_name}`,
      });

      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content:
            `🛑 **Debate Halt Requested** by **${username}** — stopping **${first.character_a_name}** vs **${first.character_b_name}** ` +
            `(Round ${first.current_round}/${first.total_rounds}).`,
        },
      };
    }

    // 3c. Top-level /debate command (two characters debating a topic)
    if (commandName === 'debate') {
      const opts = Object.fromEntries(
        (interaction.data?.options ?? []).map((o) => [o.name, o.value ?? ''])
      );
      const name1 = String(opts.character1 || '').trim();
      const name2 = String(opts.character2 || '').trim();
      const topic = String(opts.topic || '').trim();
      const settings = await getAppSettings();
      const rounds = clampDebateRounds(
        opts.rounds,
        settings.debateMaxRounds,
        settings.debateDefaultRounds
      );

      if (!name1 || !name2 || topic.length < 3) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'Provide two characters and a topic (at least 3 characters).',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const [charA, charB] = await Promise.all([
        findCharacterByName(name1, guildId),
        findCharacterByName(name2, guildId),
      ]);

      if (!charA || !charB) {
        const missing = !charA ? name1 : name2;
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Character "${missing}" not found. Try \`/character list\`.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      if (charA.id === charB.id) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'Pick two different characters to debate each other!',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const appId = interaction.application_id || process.env.DISCORD_APPLICATION_ID || '';
      const botToken = process.env.DISCORD_BOT_TOKEN;
      const scopeKey = `channel:${channelId}`;

      const activeExisting = await getActiveDebateSession({
        channelId: channelId === 'dm' ? null : channelId,
        scopeKey,
      });
      if (activeExisting) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content:
              `A debate (**${activeExisting.character_a_name}** vs **${activeExisting.character_b_name}**) is already running in this channel. ` +
              `Run \`/halt\` first to stop it.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      if (options?.scheduleBackground) {
        const task = deliverDiscordDebateChunk({
          charA,
          charB,
          topic,
          rounds,
          scopeKey,
          channelId,
          guildId,
          username,
          appId,
          interactionToken: interaction.token,
          startedAtMs: Date.now(),
          maxChunkDurationMs: options.maxDebateChunkDurationMs,
          continueDispatcher: options.debateContinueDispatcher,
        });

        options.scheduleBackground(task);
        return {
          type: DISCORD_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: DISCORD_MESSAGE_FLAG_EPHEMERAL },
        };
      }

      // Synchronous fallback (e.g. local tests without scheduleBackground)
      const result = await runCharacterDebate({
        characterAId: charA.id,
        characterBId: charB.id,
        topic,
        rounds,
        scopeKey,
      });
      if (botToken && channelId !== 'dm') {
        await sendChannelReplyMessage({
          channelId,
          content: `🎙️ **Character Debate** — **${charA.name}** vs **${charB.name}**\n**Topic:** ${topic}`,
          botToken,
        });
        for (const turn of result.turns) {
          const turnChar = turn.speaker === 'A' ? charA : charB;
          await sendCharacterWebhookMessage({
            channelId,
            guildId,
            characterId: turnChar.id,
            username: turnChar.name,
            avatarUrl: turnChar.avatar_url,
            avatarVersion: turnChar.updated_at,
            content: `*[Round ${turn.round}/${rounds}]*\n${turn.content}`,
            botToken,
          });
        }
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Debate **${charA.name} vs ${charB.name}** completed (${result.turns.length} turns).`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      const transcript = result.turns
        .map((t) => `**${t.character_name} (R${t.round}):** ${t.content}`)
        .join('\n\n');
      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: `🎙️ **${charA.name} vs ${charB.name}** — *${topic}*\n\n${transcript}`.slice(
            0,
            2000
          ),
        },
      };
    }

    if (commandName !== 'character') {
      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: 'Unsupported command.',
          flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
        },
      };
    }

    const sub = interaction.data?.options?.[0];
    const subName = sub?.name;
    const subOpts = Object.fromEntries(
      (sub?.options ?? []).map((o) => [o.name, String(o.value ?? '')])
    );

    if (subName === 'create') {
      return buildPage1Modal();
    }

    if (subName === 'list') {
      const chars = await listCharacters(guildId);
      if (chars.length === 0) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'No characters created yet. Use `/character create` to make one!',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      const lines = chars.slice(0, 15).map(
        (c) =>
          `• **${c.name}** (${c.gender}, ${c.answer_length}${c.nsfw_enabled ? ', NSFW' : ''}) — ${c.personality_traits.slice(0, 4).join(', ')}`
      );
      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: `**Available AI Characters (${chars.length}):**\n${lines.join('\n')}`,
          flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
        },
      };
    }

    if (subName === 'info') {
      const char = await findCharacterByName(subOpts.name || '', guildId);
      if (!char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Could not find character "${subOpts.name}". Try \`/character list\`.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      const snap = await getMemorySnapshot(char.id, `channel:${channelId}`);
      const b = snap?.budget;
      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content:
            `**${char.name}** · ${char.gender} · ${ANSWER_LENGTH_LABELS[char.answer_length]}${char.nsfw_enabled ? ' · Mature/NSFW' : ' · SFW'}\n` +
            `• **Traits:** ${char.personality_traits.join(', ') || 'None'}\n` +
            `• **Appearance:** ${char.appearance.length > 500 ? `${char.appearance.slice(0, 500)}…` : char.appearance}\n` +
            `• **Backstory:** ${char.backstory.length > 1000 ? `${char.backstory.slice(0, 1000)}…` : char.backstory}\n` +
            (b
              ? `• **Channel Memory:** ${b.activeWorkingMessages}/${b.maxWorkingMessages} msgs · ${b.totalStoredFacts}/${b.maxStoredFacts} facts · ${b.totalTokens}/${b.maxTotalTokens} tok`
              : ''),
          components: buildCharacterMessageComponents(char.id, getDashboardUrl(char.id)),
          flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
        },
      };
    }

    if (subName === 'summon') {
      const char = await findCharacterByName(subOpts.name || '', guildId);
      if (!char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Could not find character "${subOpts.name}". Try \`/character list\`.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const botToken = process.env.DISCORD_BOT_TOKEN;
      let activeRoleId = char.discord_role_id;
      if (botToken && guildId && !activeRoleId) {
        const createdRoleId = await ensureMentionableCharacterRole({
          guildId,
          name: char.name,
          botToken,
        });
        if (createdRoleId) {
          activeRoleId = createdRoleId;
          await updateCharacter(char.id, {
            guild_id: char.guild_id ?? guildId,
            discord_role_id: createdRoleId,
          });
        }
      }

      if (botToken && channelId !== 'dm') {
        await sendCharacterWebhookMessage({
          channelId,
          guildId,
          characterId: char.id,
          username: char.name,
          avatarUrl: char.avatar_url,
          avatarVersion: char.updated_at,
          content: formatSpawnGreeting(char, `<@${userId}>`),
          components: buildCharacterMessageComponents(char.id, getDashboardUrl(char.id)),
          botToken,
        });
      }

      const mentionText = activeRoleId ? `<@&${activeRoleId}>` : `\`@${char.name}\``;
      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: `Summoned **${char.name}** to this channel. Reply to their message, use \`/talk\`, or mention ${mentionText}!`,
          flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
        },
      };
    }

    if (subName === 'chat') {
      const char = await findCharacterByName(subOpts.name || '', guildId);
      if (!char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Character "${subOpts.name}" not found.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const openingMessage = (subOpts.message || '').trim();
      if (!openingMessage) {
        return buildReplyModal(char.id, char.name);
      }

      return runCharacterReplyInteraction({
        interaction,
        char,
        channelId,
        guildId,
        userId,
        username,
        userMessage: openingMessage,
        quoteUserMessage: false,
        scheduleBackground: options?.scheduleBackground,
      });
    }

    if (subName === 'memory') {
      const char = await findCharacterByName(subOpts.name || '', guildId);
      if (!char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Character "${subOpts.name}" not found.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const scopeKey = `channel:${channelId}`;
      if (subOpts.action === 'clear') {
        await clearCharacterMemory(char.id, scopeKey);
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Cleared working memory & facts for **${char.name}** in this channel.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const snap = await getMemorySnapshot(char.id, scopeKey);
      const b = snap!.budget;
      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content:
            `**Working Memory — ${char.name}**\n` +
            `• Window: ${b.activeWorkingMessages}/${b.maxWorkingMessages} msgs (${b.workingTokens}/${b.maxWorkingTokens} tok)\n` +
            `• Total Budget: ${b.totalTokens}/${b.maxTotalTokens} tok (${b.utilizationPct}%)\n` +
            `• Stored Facts: ${b.totalStoredFacts}/${b.maxStoredFacts}\n` +
            `• Rolling Summary: ${snap?.state.rolling_summary ? snap.state.rolling_summary.slice(0, 320) : '_None yet_'}`,
          flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
        },
      };
    }

    if (subName === 'edit') {
      const char = await findCharacterByName(subOpts.name || '', guildId);
      if (!char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Character "${subOpts.name}" not found. Try \`/character list\`.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      if (char.creator_user_id !== userId) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `You can only edit characters you created. **${char.name}** belongs to **${char.creator_username}**.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      return buildEditPage1Modal(char);
    }

    if (subName === 'delete') {
      const char = await findCharacterByName(subOpts.name || '', guildId);
      if (!char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Character "${subOpts.name}" not found.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      if (char.creator_user_id !== userId && char.creator_user_id !== 'system-seed') {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Only **${char.creator_username}** can delete **${char.name}**.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      const botToken = process.env.DISCORD_BOT_TOKEN;
      const roleGuildId = char.guild_id ?? guildId;
      if (botToken && roleGuildId && char.discord_role_id) {
        await deleteDiscordRole({
          guildId: roleGuildId,
          roleId: char.discord_role_id,
          botToken,
        });
      }
      await deleteCharacter(char.id);
      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: `Deleted character **${char.name}**.`,
          flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
        },
      };
    }
  }

  // 4. Button Clicks: Continue setup -> Page 2 Modal | Reply -> Talk to Character Modal
  if (interaction.type === DISCORD_INTERACTION_TYPE.MESSAGE_COMPONENT) {
    const customId = interaction.data?.custom_id || '';
    if (customId.startsWith('char_continue:')) {
      const draftId = customId.split(':')[1];
      const draft = await getCharacterDraft(draftId);
      if (!draft) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'Setup draft expired. Please run `/character create` again.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      return buildPage2Modal(draft.id);
    }

    if (customId.startsWith('char_edit_continue:')) {
      const [, draftId, charId] = customId.split(':');
      const [draft, char] = await Promise.all([
        getCharacterDraft(draftId),
        getCharacter(charId),
      ]);
      if (!draft || !char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: !char
              ? 'This character no longer exists.'
              : 'Edit draft expired. Please run `/character edit` again.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      if (char.creator_user_id !== userId || draft.user_id !== userId) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `You can only edit characters you created. **${char.name}** belongs to **${char.creator_username}**.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      return buildEditPage2Modal(draft.id, char);
    }

    if (customId.startsWith('char_edit_save1:')) {
      const [, draftId, charId] = customId.split(':');
      const [draft, char] = await Promise.all([
        getCharacterDraft(draftId),
        getCharacter(charId),
      ]);
      if (!draft || !char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: !char
              ? 'This character no longer exists.'
              : 'Edit draft expired. Please run `/character edit` again.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      if (char.creator_user_id !== userId || draft.user_id !== userId) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `You can only edit characters you created. **${char.name}** belongs to **${char.creator_username}**.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const botToken = process.env.DISCORD_BOT_TOKEN;
      const roleGuildId = char.guild_id ?? guildId;
      let roleId = char.discord_role_id;
      if (botToken && roleGuildId && (draft.name !== char.name || !roleId)) {
        roleId = await ensureMentionableCharacterRole({
          guildId: roleGuildId,
          name: draft.name,
          existingRoleId: roleId,
          botToken,
        });
      }

      const updated = await updateCharacter(char.id, {
        name: draft.name,
        avatar_url: draft.avatar_url ?? char.avatar_url,
        personality_traits: draft.personality_traits,
        gender: draft.gender,
        appearance: draft.appearance,
        discord_role_id: roleId,
      });

      await deleteCharacterDraft(draft.id);
      await appendActivityLog({
        level: 'info',
        source: 'interaction',
        title: `Character edited: ${updated?.name ?? draft.name}`,
        detail: `${username} updated profile details via /character edit.`,
        channel_id: channelId,
        character_name: updated?.name ?? draft.name,
      });

      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: `Updated **${updated?.name ?? draft.name}** successfully.`,
          flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
        },
      };
    }

    if (customId.startsWith('char_reply:')) {
      const characterId = customId.split(':')[1];
      const char = await getCharacter(characterId);
      if (!char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'This character no longer exists.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      return buildReplyModal(char.id, char.name);
    }
  }

  // 5. Modal Submissions (Page 1, Page 2, and Pure-Vercel Reply Modal)
  if (interaction.type === DISCORD_INTERACTION_TYPE.MODAL_SUBMIT) {
    const customId = interaction.data?.custom_id || '';
    const values = extractModalValues(
      interaction.data?.components,
      interaction.data?.resolved?.attachments
    );

    if (customId.startsWith('char_reply_submit:')) {
      const characterId = customId.split(':')[1];
      const char = await getCharacter(characterId);
      const userMessage = (values.reply_message || '').trim();
      if (!char || !userMessage) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: !char ? 'This character no longer exists.' : 'Message cannot be empty.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      return runCharacterReplyInteraction({
        interaction,
        char,
        channelId,
        guildId,
        userId,
        username,
        userMessage,
        quoteUserMessage: true,
        scheduleBackground: options?.scheduleBackground,
      });
    }

    if (customId === 'char_create_page1') {
      const name = (values.character_name || '').trim();
      const traitsRaw = values.personality_traits || '';
      const gender = (values.gender || 'Other') as CharacterGender;
      const appearance = (values.appearance || '').trim();
      const avatarUrl = await cacheDiscordAvatarUrl(values.avatar_upload || null);

      if (!name || !appearance) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'Character name and appearance are required.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const draft = await createCharacterDraft({
        user_id: userId,
        username,
        guild_id: guildId,
        channel_id: channelId,
        avatar_url: avatarUrl,
        name,
        personality_traits: traitsRaw
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        gender: ['Male', 'Female', 'Non-binary', 'Other'].includes(gender)
          ? gender
          : 'Other',
        appearance,
      });

      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: 'Page 1 saved. Click continue to finish character creation.',
          flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          components: [
            {
              type: 1,
              components: [
                {
                  type: 2,
                  style: 1,
                  label: 'Continue setup',
                  custom_id: `char_continue:${draft.id}`,
                },
              ],
            },
          ],
        },
      };
    }

    if (customId.startsWith('char_create_page2:')) {
      const draftId = customId.split(':')[1];
      const draft = await getCharacterDraft(draftId);
      if (!draft) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'Draft expired. Please run `/character create` again.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const backstory = (values.backstory || '').trim();
      const answerLength = (['short', 'medium', 'long', 'very_long'].includes(
        values.answer_length
      )
        ? values.answer_length
        : 'medium') as AnswerLength;
      const nsfwEnabled = values.nsfw_content === 'yes';

      const botToken = process.env.DISCORD_BOT_TOKEN;
      let roleId: string | null = null;
      if (botToken && guildId) {
        roleId = await createMentionableCharacterRole({
          guildId,
          name: draft.name,
          botToken,
        });
      }

      const created = await createCharacter({
        creator_user_id: draft.user_id,
        creator_username: draft.username,
        guild_id: draft.guild_id,
        name: draft.name,
        avatar_url: draft.avatar_url,
        personality_traits: draft.personality_traits,
        gender: draft.gender,
        appearance: draft.appearance,
        backstory,
        answer_length: answerLength,
        nsfw_enabled: nsfwEnabled,
        discord_role_id: roleId,
      });

      await deleteCharacterDraft(draft.id);

      const greeting = formatSpawnGreeting(created, `<@${userId}>`);
      const continueBtnRow = buildCharacterMessageComponents(
        created.id,
        getDashboardUrl(created.id)
      );

      if (botToken && channelId !== 'dm') {
        const sent = await sendCharacterWebhookMessage({
          channelId,
          guildId,
          characterId: created.id,
          username: created.name,
          avatarUrl: created.avatar_url,
          avatarVersion: created.updated_at,
          content: greeting,
          components: continueBtnRow,
          botToken,
        });

        if (sent) {
          return {
            type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {
              content: `**${created.name}** is now live in <#${channelId}>!`,
              flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
            },
          };
        }
      }

      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: greeting,
          components: continueBtnRow,
        },
      };
    }

    if (customId.startsWith('char_edit_page1:')) {
      const charId = customId.split(':')[1];
      const char = await getCharacter(charId);
      if (!char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'This character no longer exists.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      if (char.creator_user_id !== userId) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `You can only edit characters you created. **${char.name}** belongs to **${char.creator_username}**.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const name = (values.character_name || '').trim();
      const traitsRaw = values.personality_traits || '';
      const gender = (values.gender || char.gender) as CharacterGender;
      const appearance = (values.appearance || '').trim();
      const uploadedAvatar = await cacheDiscordAvatarUrl(values.avatar_upload || null);
      const avatarUrl = uploadedAvatar || char.avatar_url;

      if (!name || !appearance) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: 'Character name and appearance are required.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const draft = await createCharacterDraft({
        user_id: userId,
        username,
        guild_id: guildId,
        channel_id: channelId,
        avatar_url: avatarUrl,
        name,
        personality_traits: traitsRaw
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        gender: ['Male', 'Female', 'Non-binary', 'Other'].includes(gender)
          ? gender
          : char.gender,
        appearance,
      });

      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content:
            `Step 1 changes for **${name}** staged. Save now, or continue to edit backstory, speaking style, instructions, answer length & NSFW.`,
          flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          components: [
            {
              type: 1,
              components: [
                {
                  type: 2,
                  style: 1,
                  label: 'Edit Backstory & Settings (Step 2)',
                  custom_id: `char_edit_continue:${draft.id}:${char.id}`,
                },
                {
                  type: 2,
                  style: 3,
                  label: 'Save Changes Now',
                  custom_id: `char_edit_save1:${draft.id}:${char.id}`,
                },
              ],
            },
          ],
        },
      };
    }

    if (customId.startsWith('char_edit_page2:')) {
      const [, draftId, charId] = customId.split(':');
      const [draft, char] = await Promise.all([
        getCharacterDraft(draftId),
        getCharacter(charId),
      ]);
      if (!draft || !char) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: !char
              ? 'This character no longer exists.'
              : 'Edit draft expired. Please run `/character edit` again.',
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }
      if (char.creator_user_id !== userId || draft.user_id !== userId) {
        return {
          type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `You can only edit characters you created. **${char.name}** belongs to **${char.creator_username}**.`,
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        };
      }

      const backstory = (values.backstory || '').trim() || char.backstory;
      const speakingStyle =
        values.speaking_style !== undefined ? values.speaking_style.trim() : char.speaking_style;
      const customInstructions =
        values.custom_instructions !== undefined
          ? values.custom_instructions.trim()
          : char.custom_instructions;
      const answerLength = (['short', 'medium', 'long', 'very_long'].includes(
        values.answer_length
      )
        ? values.answer_length
        : char.answer_length) as AnswerLength;
      const nsfwEnabled =
        values.nsfw_content === 'yes'
          ? true
          : values.nsfw_content === 'no'
            ? false
            : char.nsfw_enabled;

      const botToken = process.env.DISCORD_BOT_TOKEN;
      const roleGuildId = char.guild_id ?? guildId;
      let roleId = char.discord_role_id;
      if (botToken && roleGuildId && (draft.name !== char.name || !roleId)) {
        roleId = await ensureMentionableCharacterRole({
          guildId: roleGuildId,
          name: draft.name,
          existingRoleId: roleId,
          botToken,
        });
      }

      const updated = await updateCharacter(char.id, {
        name: draft.name,
        avatar_url: draft.avatar_url ?? char.avatar_url,
        personality_traits: draft.personality_traits,
        gender: draft.gender,
        appearance: draft.appearance,
        backstory,
        speaking_style: speakingStyle,
        custom_instructions: customInstructions,
        answer_length: answerLength,
        nsfw_enabled: nsfwEnabled,
        discord_role_id: roleId,
      });

      await deleteCharacterDraft(draft.id);
      await appendActivityLog({
        level: 'info',
        source: 'interaction',
        title: `Character edited: ${updated?.name ?? draft.name}`,
        detail: `${username} updated full persona settings via /character edit.`,
        channel_id: channelId,
        character_name: updated?.name ?? draft.name,
      });

      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: `Updated **${updated?.name ?? draft.name}** (${answerLength}${nsfwEnabled ? ', NSFW' : ''}) successfully.`,
          flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
        },
      };
    }
  }

  return {
    type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content: 'Unhandled interaction type.',
      flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
    },
  };
}
