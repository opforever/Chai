import crypto from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { waitUntil } from '@vercel/functions';
import { verifyDiscordSignature } from '../core/discordCrypto.js';
import {
  formatSpawnGreeting,
  resolveCharacterFromMessage,
} from '../core/characterPrompt.js';
import { DEFAULT_MEMORY_CONFIG } from '../core/memoryEngine.js';
import type { AnswerLength, CharacterGender, FactCategory } from '../core/types.js';
import {
  addMemoryFacts,
  appendActivityLog,
  checkDatabaseHealth,
  clearActivityLogs,
  clearCharacterMemory,
  createCharacter,
  deleteCharacter,
  deleteMemoryFacts,
  getCharacter,
  getSeedAvatarPathForCharacter,
  getStorageMode,
  listActivityLogs,
  listAllScopeMessages,
  listCharacters,
  listScopesForCharacter,
  seedStarterCharacters,
  updateCharacter,
} from './db.js';
import {
  issueSessionToken,
  requireWebAdminAuth,
  verifySessionToken,
  verifyWebAdminPassword,
} from './auth.js';
import {
  handleDiscordInteraction,
  type DiscordInteractionPayload,
} from './discordInteractions.js';
import {
  handleDiscordMessageEvent,
  type DiscordGatewayMessageEvent,
} from './discordMessageHandler.js';
import {
  deleteDiscordRole,
  ensureMentionableCharacterRole,
  listBotGuilds,
  listGuildTextChannels,
  registerSlashCommands,
  sendChannelReplyMessage,
  sendCharacterWebhookMessage,
} from './discordRest.js';
import {
  clampDebateRounds,
  recordDebateInMemory,
  runCharacterDebate,
  runDebateTurn,
} from './debateService.js';
import { getGatewayStatus } from './gatewayState.js';
import {
  chatWithCharacter,
  consolidateScopeMemory,
  getMemorySnapshot,
  runCronMemoryConsolidation,
} from './memoryService.js';
import {
  getTokenHarborConfig,
  testTokenHarborConnection,
} from './tokenHarbor.js';

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

const VALID_GENDERS = new Set<CharacterGender>([
  'Male',
  'Female',
  'Non-binary',
  'Other',
]);
const VALID_LENGTHS = new Set<AnswerLength>([
  'short',
  'medium',
  'long',
  'very_long',
]);
const VALID_FACT_CATEGORIES = new Set<FactCategory>([
  'user_trait',
  'relationship',
  'event',
  'preference',
  'lore',
  'general',
]);

function safeAvatarUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed.slice(0, 1024);
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(trimmed)) {
    return trimmed.length <= 1_200_000 ? trimmed : null;
  }
  return null;
}

async function resolveDefaultDiscordGuildId(botToken: string | undefined): Promise<string | null> {
  if (!botToken) return null;
  const envGuild = (process.env.DISCORD_GUILD_ID || '').trim();
  if (envGuild) return envGuild;
  const guilds = await listBotGuilds(botToken);
  return guilds.length === 1 ? guilds[0].id : null;
}

function safeTimingEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createApiApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    })
  );

  // Health & Environment Status (never exposes secret values)
  app.get('/api/health', async (_req: Request, res: Response) => {
    const db = await checkDatabaseHealth();
    const th = getTokenHarborConfig();
    const gw = getGatewayStatus();
    res.json({
      ok: db.ok,
      storageMode: db.mode,
      databaseError: db.error ?? null,
      tokenHarbor: {
        configured: Boolean(th.apiKey),
        baseUrl: th.baseUrl,
        model: th.model,
      },
      discord: {
        applicationIdConfigured: Boolean(process.env.DISCORD_APPLICATION_ID),
        publicKeyConfigured: Boolean(process.env.DISCORD_PUBLIC_KEY),
        botTokenConfigured: Boolean(process.env.DISCORD_BOT_TOKEN),
        gatewayConnected: gw.connected,
        gatewayTag: gw.tag,
        gatewayError: gw.lastError,
      },
      memoryLimits: DEFAULT_MEMORY_CONFIG,
    });
  });

  // Web Admin Authentication (scrypt-hashed password + HMAC Bearer token)
  app.post('/api/auth/login', (req: Request, res: Response) => {
    const password =
      typeof req.body?.password === 'string' ? req.body.password : '';
    if (!verifyWebAdminPassword(password)) {
      res.status(401).json({ error: 'Invalid password.' });
      return;
    }
    const session = issueSessionToken();
    res.json({ ok: true, token: session.token, expiresAt: session.expiresAt });
  });

  app.get('/api/auth/verify', (req: Request, res: Response) => {
    const authHeader = req.header('Authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!verifySessionToken(token)) {
      res.status(401).json({ authenticated: false });
      return;
    }
    res.json({ authenticated: true });
  });

  app.post('/api/tokenharbor/test', requireWebAdminAuth, async (_req: Request, res: Response) => {
    const result = await testTokenHarborConnection();
    res.status(result.ok ? 200 : 503).json(result);
  });

  app.get('/api/schema', requireWebAdminAuth, async (_req: Request, res: Response) => {
    try {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const schemaPath = path.resolve(process.cwd(), 'supabase', 'schema.sql');
      const sql = fs.existsSync(schemaPath)
        ? fs.readFileSync(schemaPath, 'utf8')
        : '-- See supabase/schema.sql in repository root';
      res.json({ sql });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Public character portrait proxy (for Discord webhooks when avatar is base64 or bundled asset)
  app.get('/api/characters/:id/avatar', async (req: Request, res: Response) => {
    try {
      const char = await getCharacter(String(req.params.id));
      if (!char) {
        res.status(404).end();
        return;
      }

      const hasVersionQuery = typeof req.query.v === 'string' && req.query.v.trim().length > 0;
      const cacheHeader = hasVersionQuery
        ? 'public, max-age=86400, immutable'
        : 'no-cache, must-revalidate';

      if (char.avatar_url) {
        const dataMatch = char.avatar_url.match(
          /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,(.+)$/i
        );
        if (dataMatch) {
          const mime = dataMatch[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : dataMatch[1].toLowerCase();
          const buf = Buffer.from(dataMatch[2], 'base64');
          res.setHeader('Content-Type', mime);
          res.setHeader('Cache-Control', cacheHeader);
          res.send(buf);
          return;
        }
      }

      const seedPath = getSeedAvatarPathForCharacter(char);
      if (seedPath) {
        const fs = await import('node:fs');
        if (fs.existsSync(seedPath)) {
          res.setHeader('Content-Type', 'image/jpeg');
          res.setHeader('Cache-Control', cacheHeader);
          res.send(fs.readFileSync(seedPath));
          return;
        }
      }

      if (char.avatar_url && /^https?:\/\//i.test(char.avatar_url)) {
        res.redirect(302, char.avatar_url);
        return;
      }

      res.status(404).end();
    } catch {
      res.status(500).end();
    }
  });

  // List Discord servers the bot is currently in (for web character @role linking)
  app.get('/api/discord/guilds', requireWebAdminAuth, async (_req: Request, res: Response) => {
    const botToken = process.env.DISCORD_BOT_TOKEN;
    if (!botToken) {
      res.json({ configured: false, guilds: [], defaultGuildId: null });
      return;
    }
    const guilds = await listBotGuilds(botToken);
    const envGuild = (process.env.DISCORD_GUILD_ID || '').trim();
    const defaultGuildId =
      (envGuild && guilds.some((g) => g.id === envGuild) ? envGuild : null) ??
      (guilds.length === 1 ? guilds[0].id : envGuild || null);
    res.json({ configured: true, guilds, defaultGuildId });
  });

  app.get('/api/discord/channels', requireWebAdminAuth, async (req: Request, res: Response) => {
    const botToken = process.env.DISCORD_BOT_TOKEN;
    if (!botToken) {
      res.json({ configured: false, channels: [] });
      return;
    }
    const requestedGuild =
      typeof req.query.guildId === 'string' && req.query.guildId.trim()
        ? req.query.guildId.trim()
        : await resolveDefaultDiscordGuildId(botToken);
    if (!requestedGuild) {
      res.json({ configured: true, channels: [] });
      return;
    }
    const channels = await listGuildTextChannels(requestedGuild, botToken);
    res.json({ configured: true, guildId: requestedGuild, channels });
  });

  // Characters CRUD (protected)
  app.get('/api/characters', requireWebAdminAuth, async (_req: Request, res: Response) => {
    try {
      const characters = await listCharacters();
      res.json({ characters, storageMode: getStorageMode() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/characters/seed', requireWebAdminAuth, async (_req: Request, res: Response) => {
    try {
      const result = await seedStarterCharacters();
      const characters = await listCharacters();
      res.json({ ok: true, insertedCount: result.inserted.length, characters });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/characters', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const appearance =
        typeof body.appearance === 'string' ? body.appearance.trim() : '';
      const backstory =
        typeof body.backstory === 'string' ? body.backstory.trim() : '';

      if (!name || !appearance || !backstory) {
        res.status(400).json({
          error: 'Name, appearance, and backstory are required.',
        });
        return;
      }

      const traitsRaw = Array.isArray(body.personality_traits)
        ? body.personality_traits.map((t) => String(t))
        : typeof body.personality_traits === 'string'
          ? body.personality_traits.split(',')
          : [];

      const personality_traits = traitsRaw
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 12);

      if (personality_traits.length === 0) {
        res.status(400).json({
          error: 'Please provide at least one personality trait.',
        });
        return;
      }

      const gender = VALID_GENDERS.has(body.gender as CharacterGender)
        ? (body.gender as CharacterGender)
        : 'Other';
      const answer_length = VALID_LENGTHS.has(body.answer_length as AnswerLength)
        ? (body.answer_length as AnswerLength)
        : 'medium';

      const botToken = process.env.DISCORD_BOT_TOKEN;
      let targetGuildId: string | null = null;
      if (typeof body.guild_id === 'string') {
        targetGuildId = body.guild_id.trim() || null;
      } else if (body.guild_id === undefined) {
        targetGuildId = await resolveDefaultDiscordGuildId(botToken);
      }

      let discordRoleId: string | null = null;
      let discordRoleWarning: string | null = null;
      if (targetGuildId && botToken) {
        discordRoleId = await ensureMentionableCharacterRole({
          guildId: targetGuildId,
          name: name.slice(0, 60),
          botToken,
        });
        if (!discordRoleId) {
          discordRoleWarning =
            'Character saved, but the Discord @Role could not be created. Ensure the bot has Manage Roles permission in that server.';
        }
      }

      const created = await createCharacter({
        creator_user_id:
          typeof body.creator_user_id === 'string'
            ? body.creator_user_id
            : 'dashboard-user',
        creator_username:
          typeof body.creator_username === 'string' && body.creator_username.trim()
            ? body.creator_username.trim().slice(0, 40)
            : 'Creator',
        guild_id: targetGuildId,
        name: name.slice(0, 60),
        avatar_url: safeAvatarUrl(body.avatar_url),
        personality_traits,
        gender,
        appearance: appearance.slice(0, 500),
        backstory: backstory.slice(0, 1200),
        answer_length,
        nsfw_enabled: Boolean(body.nsfw_enabled),
        speaking_style:
          typeof body.speaking_style === 'string'
            ? body.speaking_style.slice(0, 400)
            : '',
        example_dialogue:
          typeof body.example_dialogue === 'string'
            ? body.example_dialogue.slice(0, 600)
            : '',
        custom_instructions:
          typeof body.custom_instructions === 'string'
            ? body.custom_instructions.slice(0, 600)
            : '',
        discord_role_id: discordRoleId,
      });

      const greeting = formatSpawnGreeting(
        created,
        `@${created.creator_username}`
      );
      res.status(201).json({ character: created, greeting, discordRoleWarning });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.patch('/api/characters/:id', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const existing = await getCharacter(id);
      if (!existing) {
        res.status(404).json({ error: 'Character not found.' });
        return;
      }

      const body = req.body as Record<string, unknown>;
      const patch: Record<string, unknown> = {};

      if (typeof body.name === 'string' && body.name.trim()) {
        patch.name = body.name.trim().slice(0, 60);
      }
      if (body.avatar_url !== undefined) {
        patch.avatar_url = safeAvatarUrl(body.avatar_url);
      }
      if (body.guild_id !== undefined) {
        patch.guild_id =
          typeof body.guild_id === 'string' && body.guild_id.trim()
            ? body.guild_id.trim()
            : null;
      }
      if (body.personality_traits !== undefined) {
        const traitsRaw = Array.isArray(body.personality_traits)
          ? body.personality_traits.map((t) => String(t))
          : typeof body.personality_traits === 'string'
            ? body.personality_traits.split(',')
            : [];
        patch.personality_traits = traitsRaw.map((t) => t.trim()).filter(Boolean).slice(0, 12);
      }
      if (VALID_GENDERS.has(body.gender as CharacterGender)) {
        patch.gender = body.gender;
      }
      if (typeof body.appearance === 'string' && body.appearance.trim()) {
        patch.appearance = body.appearance.trim().slice(0, 500);
      }
      if (typeof body.backstory === 'string' && body.backstory.trim()) {
        patch.backstory = body.backstory.trim().slice(0, 1200);
      }
      if (VALID_LENGTHS.has(body.answer_length as AnswerLength)) {
        patch.answer_length = body.answer_length;
      }
      if (typeof body.nsfw_enabled === 'boolean') {
        patch.nsfw_enabled = body.nsfw_enabled;
      }
      if (typeof body.speaking_style === 'string') {
        patch.speaking_style = body.speaking_style.slice(0, 400);
      }
      if (typeof body.example_dialogue === 'string') {
        patch.example_dialogue = body.example_dialogue.slice(0, 600);
      }
      if (typeof body.custom_instructions === 'string') {
        patch.custom_instructions = body.custom_instructions.slice(0, 600);
      }

      const nextGuildId =
        patch.guild_id !== undefined ? (patch.guild_id as string | null) : existing.guild_id;
      const nextName =
        typeof patch.name === 'string' ? patch.name : existing.name;
      const botToken = process.env.DISCORD_BOT_TOKEN;
      let discordRoleWarning: string | null = null;

      if (botToken) {
        if (nextGuildId) {
          const sameGuild = existing.guild_id === nextGuildId;
          if (!sameGuild && existing.guild_id && existing.discord_role_id) {
            await deleteDiscordRole({
              guildId: existing.guild_id,
              roleId: existing.discord_role_id,
              botToken,
            });
          }
          if (!sameGuild || !existing.discord_role_id || nextName !== existing.name) {
            const roleId = await ensureMentionableCharacterRole({
              guildId: nextGuildId,
              name: nextName,
              existingRoleId: sameGuild ? existing.discord_role_id : null,
              botToken,
            });
            patch.discord_role_id = roleId;
            if (!roleId) {
              discordRoleWarning =
                'Character updated, but the Discord @Role could not be synced (check Manage Roles permission).';
            }
          }
        } else if (patch.guild_id === null && existing.guild_id && existing.discord_role_id) {
          await deleteDiscordRole({
            guildId: existing.guild_id,
            roleId: existing.discord_role_id,
            botToken,
          });
          patch.discord_role_id = null;
        }
      }

      const updated = await updateCharacter(id, patch);
      if (!updated) {
        res.status(404).json({ error: 'Character not found.' });
        return;
      }
      res.json({ character: updated, discordRoleWarning });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/characters/:id/sync-role', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const char = await getCharacter(id);
      if (!char) {
        res.status(404).json({ error: 'Character not found.' });
        return;
      }

      const botToken = process.env.DISCORD_BOT_TOKEN;
      if (!botToken) {
        res.status(400).json({ error: 'DISCORD_BOT_TOKEN is not configured on the server.' });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const requestedGuildId =
        typeof body.guild_id === 'string' && body.guild_id.trim()
          ? body.guild_id.trim()
          : null;
      const targetGuildId =
        requestedGuildId ?? char.guild_id ?? (await resolveDefaultDiscordGuildId(botToken));

      if (!targetGuildId) {
        res.status(400).json({
          error: 'Select a Discord server first (bot may be in multiple servers or none).',
        });
        return;
      }

      const sameGuild = char.guild_id === targetGuildId;
      if (!sameGuild && char.guild_id && char.discord_role_id) {
        await deleteDiscordRole({
          guildId: char.guild_id,
          roleId: char.discord_role_id,
          botToken,
        });
      }

      const roleId = await ensureMentionableCharacterRole({
        guildId: targetGuildId,
        name: char.name,
        existingRoleId: sameGuild ? char.discord_role_id : null,
        botToken,
      });

      if (!roleId) {
        res.status(502).json({
          error:
            'Discord did not create the @Role. Make sure the bot is in that server and has Manage Roles permission.',
        });
        return;
      }

      const updated = await updateCharacter(char.id, {
        guild_id: targetGuildId,
        discord_role_id: roleId,
      });
      res.json({ character: updated ?? char, roleId });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/characters/:id', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const existing = await getCharacter(id);
      const botToken = process.env.DISCORD_BOT_TOKEN;
      if (botToken && existing?.guild_id && existing?.discord_role_id) {
        await deleteDiscordRole({
          guildId: existing.guild_id,
          roleId: existing.discord_role_id,
          botToken,
        });
      }
      const ok = await deleteCharacter(id);
      if (!ok) {
        res.status(404).json({ error: 'Character not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Direct character chat (also powers Dashboard chat)
  app.post('/api/chat', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const characterId = typeof body.characterId === 'string' ? body.characterId : '';
      const scopeKey =
        typeof body.scopeKey === 'string' && body.scopeKey.trim()
          ? body.scopeKey.trim()
          : 'sim:main-channel';
      const authorName =
        typeof body.authorName === 'string' && body.authorName.trim()
          ? body.authorName.trim().slice(0, 40)
          : 'husSON';
      const content = typeof body.content === 'string' ? body.content.trim() : '';

      if (!characterId || !content) {
        res.status(400).json({ error: 'characterId and content are required.' });
        return;
      }

      const result = await chatWithCharacter({
        characterId,
        scopeKey,
        authorId: 'dashboard-user',
        authorName,
        content: content.slice(0, 1500),
      });

      res.json(result);
    } catch (err) {
      const msg = (err as Error).message;
      const status = /TOKENHARBOR_API_KEY/i.test(msg) ? 503 : 500;
      res.status(status).json({ error: msg });
    }
  });

  // Authentic Discord Channel Simulator: resolves reply-to OR @CharacterName mention automatically
  app.get('/api/simulator/messages', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const scopeKey =
        typeof req.query.scopeKey === 'string' && req.query.scopeKey.trim()
          ? req.query.scopeKey.trim()
          : 'sim:main-channel';
      const messages = await listAllScopeMessages(scopeKey, 60);
      res.json({ messages, scopeKey });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/simulator/message', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const scopeKey =
        typeof body.scopeKey === 'string' && body.scopeKey.trim()
          ? body.scopeKey.trim()
          : 'sim:main-channel';
      const authorName =
        typeof body.authorName === 'string' && body.authorName.trim()
          ? body.authorName.trim().slice(0, 40)
          : 'husSON';
      const content = typeof body.content === 'string' ? body.content.trim() : '';
      const repliedCharacterId =
        typeof body.repliedCharacterId === 'string' ? body.repliedCharacterId : null;
      const activeChannelCharacterId =
        typeof body.activeChannelCharacterId === 'string'
          ? body.activeChannelCharacterId
          : null;
      const replyToMessageId =
        typeof body.replyToMessageId === 'string' ? body.replyToMessageId : null;

      if (!content) {
        res.status(400).json({ error: 'Message content cannot be empty.' });
        return;
      }

      const characters = await listCharacters();
      const resolved = resolveCharacterFromMessage({
        content,
        characters,
        repliedCharacterId,
        activeChannelCharacterId,
      });

      if (!resolved) {
        res.status(400).json({
          error:
            'No character addressed. Mention @CharacterName or click Reply on a character message.',
        });
        return;
      }

      const result = await chatWithCharacter({
        characterId: resolved.character.id,
        scopeKey,
        authorId: 'dashboard-user',
        authorName,
        content: resolved.cleanedContent,
        replyToId: replyToMessageId,
      });

      res.json({
        ...result,
        matchedCharacter: resolved.character,
        matchType: resolved.matchType,
      });
    } catch (err) {
      const msg = (err as Error).message;
      const status = /TOKENHARBOR_API_KEY/i.test(msg) ? 503 : 500;
      res.status(status).json({ error: msg });
    }
  });

  // Character Debate Arena (Web Studio + Optional Discord Channel Broadcast)
  app.post('/api/debate', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const characterAId = typeof body.characterAId === 'string' ? body.characterAId : '';
      const characterBId = typeof body.characterBId === 'string' ? body.characterBId : '';
      const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
      const rounds = clampDebateRounds(body.rounds);
      const stanceA = typeof body.stanceA === 'string' ? body.stanceA.trim() : undefined;
      const stanceB = typeof body.stanceB === 'string' ? body.stanceB.trim() : undefined;
      const discordChannelId =
        typeof body.discordChannelId === 'string' && body.discordChannelId.trim()
          ? body.discordChannelId.trim()
          : null;
      const scopeKey =
        typeof body.scopeKey === 'string' && body.scopeKey.trim()
          ? body.scopeKey.trim()
          : discordChannelId
            ? `channel:${discordChannelId}`
            : 'sim:debate';

      if (!characterAId || !characterBId || !topic) {
        res.status(400).json({ error: 'characterAId, characterBId, and topic are required.' });
        return;
      }

      const botToken = process.env.DISCORD_BOT_TOKEN;
      if (discordChannelId && botToken) {
        const [charA, charB] = await Promise.all([
          getCharacter(characterAId),
          getCharacter(characterBId),
        ]);
        if (charA && charB) {
          await sendChannelReplyMessage({
            channelId: discordChannelId,
            content:
              `🎙️ **Character Debate** — **${charA.name}** vs **${charB.name}**\n` +
              `**Topic:** ${topic}\n*${rounds} round${rounds === 1 ? '' : 's'} · Launched from Studio*`,
            botToken,
          });
        }
      }

      const result = await runCharacterDebate({
        characterAId,
        characterBId,
        topic,
        rounds,
        scopeKey,
        stanceA,
        stanceB,
        onTurnReady: async (turn) => {
          if (!discordChannelId || !botToken) return;
          const turnChar = await getCharacter(turn.character_id);
          if (!turnChar) return;
          await sendCharacterWebhookMessage({
            channelId: discordChannelId,
            guildId: turnChar.guild_id,
            characterId: turnChar.id,
            username: turnChar.name,
            avatarUrl: turnChar.avatar_url,
            avatarVersion: turnChar.updated_at,
            content: `*[Round ${turn.round}/${rounds}]*\n${turn.content}`,
            botToken,
          });
        },
      });

      if (discordChannelId && botToken) {
        await sendChannelReplyMessage({
          channelId: discordChannelId,
          content: `🏁 **Debate Concluded** — **${result.characterA.name}** vs **${result.characterB.name}** (${result.turns.length} turns · ${result.totalLatencyMs}ms).`,
          botToken,
        });
      }

      res.json(result);
    } catch (err) {
      const msg = (err as Error).message;
      const status = /TOKENHARBOR_API_KEY/i.test(msg)
        ? 503
        : /not found|different|least 3/i.test(msg)
          ? 400
          : 500;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/debate/turn', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const characterAId = typeof body.characterAId === 'string' ? body.characterAId : '';
      const characterBId = typeof body.characterBId === 'string' ? body.characterBId : '';
      const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
      const totalRounds = clampDebateRounds(body.totalRounds);
      const round = Math.max(1, Math.min(totalRounds, Number(body.round) || 1));
      const speaker = body.speaker === 'B' ? 'B' : 'A';
      const transcript = Array.isArray(body.transcript) ? body.transcript : [];
      const stanceA = typeof body.stanceA === 'string' ? body.stanceA.trim() : undefined;
      const stanceB = typeof body.stanceB === 'string' ? body.stanceB.trim() : undefined;
      const discordChannelId =
        typeof body.discordChannelId === 'string' && body.discordChannelId.trim()
          ? body.discordChannelId.trim()
          : null;
      const announceOpener = Boolean(body.announceOpener);
      const scopeKey =
        typeof body.scopeKey === 'string' && body.scopeKey.trim()
          ? body.scopeKey.trim()
          : discordChannelId
            ? `channel:${discordChannelId}`
            : 'sim:debate';

      if (!characterAId || !characterBId || topic.length < 3) {
        res.status(400).json({ error: 'Valid characterAId, characterBId, and topic are required.' });
        return;
      }
      if (characterAId === characterBId) {
        res.status(400).json({ error: 'Select two different characters.' });
        return;
      }

      const [characterA, characterB] = await Promise.all([
        getCharacter(characterAId),
        getCharacter(characterBId),
      ]);
      if (!characterA || !characterB) {
        res.status(404).json({ error: 'Character not found.' });
        return;
      }

      const botToken = process.env.DISCORD_BOT_TOKEN;
      if (announceOpener && discordChannelId && botToken) {
        await sendChannelReplyMessage({
          channelId: discordChannelId,
          content:
            `🎙️ **Character Debate** — **${characterA.name}** vs **${characterB.name}**\n` +
            `**Topic:** ${topic}\n*${totalRounds} round${totalRounds === 1 ? '' : 's'} · Launched from Studio*`,
          botToken,
        });
      }

      const turn = await runDebateTurn({
        characterA,
        characterB,
        topic,
        round,
        totalRounds,
        speaker,
        transcript,
        scopeKey,
        stanceA,
        stanceB,
      });

      if (discordChannelId && botToken) {
        const turnChar = speaker === 'A' ? characterA : characterB;
        await sendCharacterWebhookMessage({
          channelId: discordChannelId,
          guildId: turnChar.guild_id,
          characterId: turnChar.id,
          username: turnChar.name,
          avatarUrl: turnChar.avatar_url,
          avatarVersion: turnChar.updated_at,
          content: `*[Round ${turn.round}/${totalRounds}]*\n${turn.content}`,
          botToken,
        });
      }

      res.json({ turn });
    } catch (err) {
      const msg = (err as Error).message;
      const status = /TOKENHARBOR_API_KEY/i.test(msg) ? 503 : 500;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/debate/finalize', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const characterAId = typeof body.characterAId === 'string' ? body.characterAId : '';
      const characterBId = typeof body.characterBId === 'string' ? body.characterBId : '';
      const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
      const turns = Array.isArray(body.turns) ? body.turns : [];
      const totalLatencyMs = Number(body.totalLatencyMs || 0);
      const discordChannelId =
        typeof body.discordChannelId === 'string' && body.discordChannelId.trim()
          ? body.discordChannelId.trim()
          : null;
      const scopeKey =
        typeof body.scopeKey === 'string' && body.scopeKey.trim()
          ? body.scopeKey.trim()
          : discordChannelId
            ? `channel:${discordChannelId}`
            : 'sim:debate';

      const [characterA, characterB] = await Promise.all([
        getCharacter(characterAId),
        getCharacter(characterBId),
      ]);
      if (!characterA || !characterB) {
        res.status(404).json({ error: 'Character not found.' });
        return;
      }

      await recordDebateInMemory({
        characterA,
        characterB,
        topic,
        turns,
        scopeKey,
      });

      const botToken = process.env.DISCORD_BOT_TOKEN;
      if (discordChannelId && botToken) {
        await sendChannelReplyMessage({
          channelId: discordChannelId,
          content: `🏁 **Debate Concluded** — **${characterA.name}** vs **${characterB.name}** (${turns.length} turns · ${totalLatencyMs}ms).`,
          botToken,
        });
      }

      await appendActivityLog({
        level: 'info',
        source: discordChannelId ? 'webhook' : 'system',
        title: `Debate: ${characterA.name} vs ${characterB.name}`,
        detail: `Topic: "${topic}" (${turns.length} turns)`,
        channel_id: discordChannelId,
        character_name: `${characterA.name} vs ${characterB.name}`,
        latency_ms: totalLatencyMs || null,
      });

      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Working Memory Inspection & Management
  app.get('/api/memory/:characterId/scopes', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const scopes = await listScopesForCharacter(String(req.params.characterId));
      res.json({ scopes });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/memory/:characterId', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const scopeKey =
        typeof req.query.scopeKey === 'string' && req.query.scopeKey.trim()
          ? req.query.scopeKey.trim()
          : 'sim:main-channel';
      const snapshot = await getMemorySnapshot(String(req.params.characterId), scopeKey);
      if (!snapshot) {
        res.status(404).json({ error: 'Character not found.' });
        return;
      }
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/memory/:characterId/consolidate', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const scopeKey =
        typeof req.body?.scopeKey === 'string' && req.body.scopeKey.trim()
          ? req.body.scopeKey.trim()
          : 'sim:main-channel';
      const snapshot = await consolidateScopeMemory(
        String(req.params.characterId),
        scopeKey,
        true
      );
      if (!snapshot) {
        res.status(404).json({ error: 'Character not found.' });
        return;
      }
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/memory/:characterId/facts', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const characterId = String(req.params.characterId);
      const char = await getCharacter(characterId);
      if (!char) {
        res.status(404).json({ error: 'Character not found.' });
        return;
      }
      const scopeKey =
        typeof req.body?.scopeKey === 'string' && req.body.scopeKey.trim()
          ? req.body.scopeKey.trim()
          : 'sim:main-channel';
      const factText =
        typeof req.body?.fact_text === 'string' ? req.body.fact_text.trim() : '';
      if (factText.length < 6) {
        res.status(400).json({ error: 'Fact must be at least 6 characters.' });
        return;
      }
      const category = VALID_FACT_CATEGORIES.has(req.body?.category as FactCategory)
        ? (req.body.category as FactCategory)
        : 'general';
      const importance =
        typeof req.body?.importance === 'number'
          ? Math.max(1, Math.min(10, Math.round(req.body.importance)))
          : 7;

      await addMemoryFacts(characterId, scopeKey, [
        { fact_text: factText, category, importance },
      ]);
      const snapshot = await getMemorySnapshot(characterId, scopeKey);
      res.status(201).json(snapshot);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/memory/:characterId/facts/:factId', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const scopeKey =
        typeof req.query.scopeKey === 'string' && req.query.scopeKey.trim()
          ? req.query.scopeKey.trim()
          : 'sim:main-channel';
      await deleteMemoryFacts([String(req.params.factId)]);
      const snapshot = await getMemorySnapshot(String(req.params.characterId), scopeKey);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/memory/:characterId', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const scopeKey =
        typeof req.query.scopeKey === 'string' && req.query.scopeKey.trim()
          ? req.query.scopeKey.trim()
          : 'sim:main-channel';
      await clearCharacterMemory(String(req.params.characterId), scopeKey);
      const snapshot = await getMemorySnapshot(String(req.params.characterId), scopeKey);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Discord Serverless Interactions Endpoint (Vercel 24/7 HTTP Webhook)
  app.post('/api/discord/interactions', async (req: Request, res: Response) => {
    const publicKeyHex = process.env.DISCORD_PUBLIC_KEY;
    const signatureHex = req.header('X-Signature-Ed25519');
    const timestamp = req.header('X-Signature-Timestamp');
    const rawBody = (req as RawBodyRequest).rawBody ?? JSON.stringify(req.body);

    const isValid = verifyDiscordSignature({
      rawBody,
      signatureHex,
      timestamp,
      publicKeyHex,
    });

    if (!isValid) {
      res.status(401).send('Invalid request signature');
      return;
    }

    try {
      const payload = req.body as DiscordInteractionPayload;
      const responsePayload = await handleDiscordInteraction(payload, {
        scheduleBackground: (task) => waitUntil(task),
      });
      res.json(responsePayload);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Discord Gateway HTTP Relay Bridge (allows tiny Gateway worker to forward MESSAGE_CREATE to Vercel)
  app.post('/api/discord/message-event', async (req: Request, res: Response) => {
    const expectedSecret = (process.env.GATEWAY_RELAY_SECRET || '').trim();
    if (expectedSecret) {
      const authHeader = req.header('Authorization') || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      if (!token || !safeTimingEqual(token, expectedSecret)) {
        await appendActivityLog({
          level: 'error',
          source: 'gateway',
          title: 'Gateway relay rejected (401 Unauthorized)',
          detail: 'GATEWAY_RELAY_SECRET mismatch between Cloudflare Gateway and Vercel.',
        });
        res.status(401).json({ error: 'Unauthorized gateway relay token.' });
        return;
      }
    }

    try {
      const event = req.body as DiscordGatewayMessageEvent;
      const outcome = await handleDiscordMessageEvent(event, {
        scheduleBackground: (task) => waitUntil(task),
      });
      res.json(outcome);
    } catch (err) {
      const msg = (err as Error).message || 'Unknown error';
      res.status(500).json({ error: msg });
    }
  });

  // Live Activity & Error Logs (protected)
  app.get('/api/logs', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const limit = Number(req.query.limit || 60);
      const logs = await listActivityLogs(Number.isFinite(limit) ? limit : 60);
      res.json({ logs, storageMode: getStorageMode() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/logs', requireWebAdminAuth, async (_req: Request, res: Response) => {
    try {
      await clearActivityLogs();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Probe external Cloudflare Workers Gateway status or trigger /reconnect (protected)
  app.post('/api/discord/gateway-probe', requireWebAdminAuth, async (req: Request, res: Response) => {
    const rawUrl =
      typeof req.body?.gatewayUrl === 'string' && req.body.gatewayUrl.trim()
        ? req.body.gatewayUrl.trim()
        : (process.env.CLOUDFLARE_GATEWAY_URL || '').trim();

    if (!rawUrl) {
      res.status(400).json({
        error: 'Enter your Cloudflare Workers URL (e.g. https://harborcord-gateway.<name>.workers.dev).',
      });
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Invalid protocol');
      }
    } catch {
      res.status(400).json({ error: 'Invalid Cloudflare Gateway URL.' });
      return;
    }

    const action = req.body?.action === 'reconnect' ? '/reconnect' : '/';
    const targetUrl = `${parsed.origin}${action}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);

    try {
      const gwRes = await fetch(targetUrl, {
        method: 'GET',
        signal: controller.signal,
      });
      clearTimeout(timer);
      const text = await gwRes.text();
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        res.status(502).json({
          error: `Gateway returned non-JSON HTTP ${gwRes.status}: ${text.slice(0, 160)}`,
        });
        return;
      }

      if (payload.connected === false || payload.lastError || payload.lastRelayError) {
        await appendActivityLog({
          level: payload.connected === false ? 'error' : 'warn',
          source: 'gateway',
          title:
            payload.connected === false
              ? 'Cloudflare Gateway disconnected'
              : 'Cloudflare Gateway reported relay warning',
          detail: [
            payload.lastError ? `Gateway: ${String(payload.lastError)}` : null,
            payload.lastHint ? `Hint: ${String(payload.lastHint)}` : null,
            payload.lastRelayError ? `Relay: ${String(payload.lastRelayError)}` : null,
          ]
            .filter(Boolean)
            .join(' · '),
        });
      }

      res.json({ ok: true, probedUrl: targetUrl, status: payload });
    } catch (err) {
      clearTimeout(timer);
      const msg = (err as Error).message || 'Probe failed';
      await appendActivityLog({
        level: 'error',
        source: 'gateway',
        title: 'Cloudflare Gateway unreachable',
        detail: `${targetUrl}: ${msg}`,
      });
      res.status(502).json({ error: `Could not reach ${targetUrl}: ${msg}` });
    }
  });

  // Register Discord Slash Commands via UI or API (protected)
  app.post('/api/discord/register-commands', requireWebAdminAuth, async (req: Request, res: Response) => {
    const applicationId = (process.env.DISCORD_APPLICATION_ID || '').trim();
    const botToken = (process.env.DISCORD_BOT_TOKEN || '').trim();
    const guildId =
      typeof req.body?.guildId === 'string' && req.body.guildId.trim()
        ? req.body.guildId.trim()
        : undefined;

    if (!applicationId || !botToken) {
      res.status(400).json({
        error:
          'DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN must be configured in server environment variables.',
      });
      return;
    }

    try {
      const result = await registerSlashCommands({ applicationId, botToken, guildId });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Vercel Cron: Background Working Memory Consolidation
  app.get('/api/cron/consolidate', async (req: Request, res: Response) => {
    const cronSecret = (process.env.CRON_SECRET || '').trim();
    if (cronSecret) {
      const auth = req.header('Authorization') || '';
      const provided = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!provided || !safeTimingEqual(provided, cronSecret)) {
        res.status(401).json({ error: 'Unauthorized cron trigger.' });
        return;
      }
    }

    try {
      const summary = await runCronMemoryConsolidation();
      res.json({ ok: true, ...summary });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  return app;
}
