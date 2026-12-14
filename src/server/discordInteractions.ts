import {
  DISCORD_INTERACTION_TYPE,
  DISCORD_MESSAGE_FLAG_EPHEMERAL,
  DISCORD_RESPONSE_TYPE,
} from '../core/discordCrypto';
import { formatSpawnGreeting } from '../core/characterPrompt';
import type { AnswerLength, CharacterGender } from '../core/types';
import {
  clearCharacterMemory,
  createCharacter,
  createCharacterDraft,
  deleteCharacter,
  deleteCharacterDraft,
  findCharacterByName,
  getCharacterDraft,
  listCharacters,
} from './db';
import {
  createMentionableCharacterRole,
  deleteOriginalInteractionResponse,
  editOriginalInteractionResponse,
  sendCharacterWebhookMessage,
  triggerChannelTyping,
} from './discordRest';
import { getCharacter } from './db';
import { chatWithCharacter, getMemorySnapshot } from './memoryService';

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
    custom_id?: string;
    options?: Array<{
      name: string;
      type: number;
      value?: string;
      options?: Array<{ name: string; type: number; value?: string }>;
    }>;
    components?: DiscordModalNode[];
    resolved?: {
      attachments?: Record<string, { id: string; url: string; filename?: string }>;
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
  const base = (process.env.APP_URL || 'https://harborcord.vercel.app').replace(/\/+$/, '');
  return characterId ? `${base}/?character=${characterId}` : base;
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
            max_length: 200,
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
            max_length: 500,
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
            max_length: 1000,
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

function buildCharacterMessageComponents(characterId: string, continueUrl?: string) {
  const buttons: unknown[] = [
    {
      type: 2,
      style: 1,
      label: 'Reply',
      custom_id: `char_reply:${characterId}`,
    },
  ];
  if (continueUrl) {
    buttons.push({
      type: 2,
      style: 5,
      label: 'Continue setup',
      url: continueUrl,
    });
  }
  return [{ type: 1, components: buttons }];
}

export async function handleDiscordInteraction(
  interaction: DiscordInteractionPayload,
  options?: { scheduleBackground?: (task: Promise<void>) => void }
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

  // 2. Slash Commands (/character ...)
  if (interaction.type === DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND) {
    const commandName = interaction.data?.name;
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
      (sub?.options ?? []).map((o) => [o.name, o.value ?? ''])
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
      if (botToken && channelId !== 'dm') {
        await sendCharacterWebhookMessage({
          channelId,
          guildId,
          characterId: char.id,
          username: char.name,
          avatarUrl: char.avatar_url,
          content: formatSpawnGreeting(char, `<@${userId}>`),
          components: buildCharacterMessageComponents(char.id, getDashboardUrl(char.id)),
          botToken,
        });
      }

      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: `Summoned **${char.name}** to this channel. Click **Reply** on their message, use \`/character chat\`, or mention \`@${char.name}\`!`,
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

      const appId = interaction.application_id || process.env.DISCORD_APPLICATION_ID || '';
      const runDeferredChat = async () => {
        const botToken = process.env.DISCORD_BOT_TOKEN;
        if (botToken && channelId !== 'dm') {
          void triggerChannelTyping(channelId, botToken);
        }
        try {
          const result = await chatWithCharacter({
            characterId: char.id,
            scopeKey: `channel:${channelId}`,
            authorId: userId,
            authorName: username,
            content: openingMessage,
          });

          if (botToken && channelId !== 'dm') {
            const sent = await sendCharacterWebhookMessage({
              channelId,
              guildId,
              characterId: char.id,
              username: char.name,
              avatarUrl: char.avatar_url,
              content: result.reply,
              components: buildCharacterMessageComponents(char.id),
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
              content: `**${char.name}:** ${result.reply}`,
              components: buildCharacterMessageComponents(char.id),
            });
          }
        } catch (err) {
          if (appId) {
            await editOriginalInteractionResponse({
              applicationId: appId,
              interactionToken: interaction.token,
              content: `Could not reach **${char.name}**: ${(err as Error).message}`,
            });
          }
        }
      };

      if (options?.scheduleBackground) {
        options.scheduleBackground(runDeferredChat());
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
        content: openingMessage,
      });

      const botToken = process.env.DISCORD_BOT_TOKEN;
      if (botToken && channelId !== 'dm') {
        await sendCharacterWebhookMessage({
          channelId,
          guildId,
          characterId: char.id,
          username: char.name,
          avatarUrl: char.avatar_url,
          content: result.reply,
          components: buildCharacterMessageComponents(char.id),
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
          components: buildCharacterMessageComponents(char.id),
        },
      };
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

  // 3. Button Clicks: Continue setup -> Page 2 Modal | Reply -> Talk to Character Modal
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

  // 4. Modal Submissions (Page 1, Page 2, and Pure-Vercel Reply Modal)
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

      const appId = interaction.application_id || process.env.DISCORD_APPLICATION_ID || '';
      const runDeferredReply = async () => {
        const botToken = process.env.DISCORD_BOT_TOKEN;
        if (botToken && channelId !== 'dm') {
          void triggerChannelTyping(channelId, botToken);
        }
        try {
          const result = await chatWithCharacter({
            characterId: char.id,
            scopeKey: `channel:${channelId}`,
            authorId: userId,
            authorName: username,
            content: userMessage,
          });

          if (botToken && channelId !== 'dm') {
            const sent = await sendCharacterWebhookMessage({
              channelId,
              guildId,
              characterId: char.id,
              username: char.name,
              avatarUrl: char.avatar_url,
              content: `> *${username}: ${userMessage.slice(0, 120)}*\n${result.reply}`,
              components: buildCharacterMessageComponents(char.id),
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
              content: `**${char.name}:** ${result.reply}`,
              components: buildCharacterMessageComponents(char.id),
            });
          }
        } catch (err) {
          if (appId) {
            await editOriginalInteractionResponse({
              applicationId: appId,
              interactionToken: interaction.token,
              content: `Could not reach **${char.name}**: ${(err as Error).message}`,
            });
          }
        }
      };

      if (options?.scheduleBackground) {
        options.scheduleBackground(runDeferredReply());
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
      });

      return {
        type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: `**${char.name}:** ${result.reply}`,
          components: buildCharacterMessageComponents(char.id),
        },
      };
    }

    if (customId === 'char_create_page1') {
      const name = (values.character_name || '').trim();
      const traitsRaw = values.personality_traits || '';
      const gender = (values.gender || 'Other') as CharacterGender;
      const appearance = (values.appearance || '').trim();
      const avatarUrl = values.avatar_upload || null;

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
  }

  return {
    type: DISCORD_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content: 'Unhandled interaction type.',
      flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
    },
  };
}
