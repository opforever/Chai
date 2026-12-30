import crypto from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { waitUntil } from '@vercel/functions';
import { verifyDiscordSignature } from '../core/discordCrypto.js';
import {
  formatSpawnGreeting,
  resolveCharacterFromMessage,
} from '../core/characterPrompt.js';
import { memoryConfigFromSettings } from '../core/settings.js';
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
  finishDebateSession,
  getAppSettings,
  getCharacter,
  getCharacterAvatarRecord,
  getSeedAvatarPathForCharacter,
  getStorageMode,
  isDebateHalted,
  listActiveDebateSessions,
  listActivityLogs,
  listAllScopeMessages,
  listCharacters,
  listScopesForCharacter,
  markMessageRepliesMuted,
  requestDebateHalt,
  resetAppSettings,
  saveAppSettings,
  seedStarterCharacters,
  startDebateSession,
  updateCharacter,
  updateDebateSessionRound,
} from './db.js';
import {
  issueSessionToken,
  requireWebAdminAuth,
  verifySessionToken,
  verifyWebAdminPassword,
} from './auth.js';
import {
  handleDiscordInteraction,
  resumeDiscordDebateChunk,
  verifyDebateContinuation,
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
  listChannelMessages,
  listGuildMembers,
  listGuildTextChannels,
  registerSlashCommands,
  sendChannelReplyMessage,
  sendCharacterWebhookMessage,
  sendDiscordWebhookMessage,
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
  getEffectiveTokenHarborConfig,
  getElectronHubConfig,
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

function isBlockedPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }
  return false;
}

function validatePublicAvatarHttpUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length > 1024) {
    return { ok: false, error: 'Avatar URL must be 1024 characters or fewer.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Avatar URL must be a valid https:// or http:// image link.' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Avatar URL must start with https:// or http://.' };
  }
  if (isBlockedPrivateHost(parsed.hostname)) {
    return { ok: false, error: 'Avatar URL cannot point to a private or localhost address.' };
  }
  return { ok: true, url: parsed.toString() };
}

async function resolveDefaultDiscordGuildId(botToken: string | undefined): Promise<string | null> {
  if (!botToken) return null;
  const settings = await getAppSettings();
  if (settings.defaultGuildId) return settings.defaultGuildId;
  const envGuild = (process.env.DISCORD_GUILD_ID || '').trim();
  if (envGuild) return envGuild;
  const guilds = await listBotGuilds(botToken);
  return guilds.length === 1 ? guilds[0].id : null;
}

function getNonSecretEnvDefaults() {
  const thEnv = getTokenHarborConfig();
  const ehEnv = getElectronHubConfig();
  return {
    tokenHarborBaseUrl: thEnv.baseUrl,
    tokenHarborModel: thEnv.model,
    tokenHarborConfigured: Boolean(thEnv.apiKey),
    electronHubBaseUrl: ehEnv.baseUrl,
    electronHubModel: ehEnv.model,
    electronHubConfigured: Boolean(ehEnv.apiKey),
    defaultGuildId: (process.env.DISCORD_GUILD_ID || '').trim(),
    discordTestChannelId: (process.env.channelid_to_test_in || '').trim(),
    publicAppUrl: (process.env.APP_URL || '').trim().replace(/\/+$/, ''),
  };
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
      limit: '10mb',
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    })
  );

  // Health & Environment Status (never exposes secret values)
  app.get('/api/health', async (_req: Request, res: Response) => {
    const [db, th, settings] = await Promise.all([
      checkDatabaseHealth(),
      getEffectiveTokenHarborConfig(),
      getAppSettings(),
    ]);
    const gw = getGatewayStatus();
    res.json({
      ok: db.ok,
      storageMode: db.mode,
      databaseError: db.error ?? null,
      tokenHarbor: {
        configured: Boolean(th.apiKey),
        provider: th.provider,
        providerLabel: th.providerLabel,
        apiKeyEnvName: th.apiKeyEnvName,
        baseUrl: th.baseUrl,
        model: th.model,
        temperature: th.temperature,
        timeoutMs: th.timeoutMs,
        providers: {
          tokenharbor: { configured: Boolean(getTokenHarborConfig().apiKey) },
          electronhub: { configured: Boolean(getElectronHubConfig().apiKey) },
        },
      },
      discord: {
        applicationIdConfigured: Boolean(process.env.DISCORD_APPLICATION_ID),
        publicKeyConfigured: Boolean(process.env.DISCORD_PUBLIC_KEY),
        botTokenConfigured: Boolean(process.env.DISCORD_BOT_TOKEN),
        gatewayConnected: gw.connected,
        gatewayTag: gw.tag,
        gatewayError: gw.lastError,
      },
      memoryLimits: memoryConfigFromSettings(settings),
      debateSettings: {
        maxRounds: settings.debateMaxRounds,
        defaultRounds: settings.debateDefaultRounds,
        minTurnWords: settings.debateMinTurnWords,
        delayMs: settings.debateDelayMs,
      },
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
      const char = await getCharacterAvatarRecord(String(req.params.id));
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

  // Runtime Application Settings (editable via Web Studio without redeploying)
  app.get('/api/settings', requireWebAdminAuth, async (_req: Request, res: Response) => {
    try {
      const settings = await getAppSettings();
      res.json({ settings, envDefaults: getNonSecretEnvDefaults() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  const handleSaveSettings = async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const settings = await saveAppSettings(body);
      res.json({ ok: true, settings, envDefaults: getNonSecretEnvDefaults() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  };
  app.put('/api/settings', requireWebAdminAuth, handleSaveSettings);
  app.patch('/api/settings', requireWebAdminAuth, handleSaveSettings);

  app.post('/api/settings/reset', requireWebAdminAuth, async (_req: Request, res: Response) => {
    try {
      const settings = await resetAppSettings();
      res.json({ ok: true, settings, envDefaults: getNonSecretEnvDefaults() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // List Discord servers the bot is currently in (for web character @role linking)
  app.get('/api/discord/guilds', requireWebAdminAuth, async (_req: Request, res: Response) => {
    const settings = await getAppSettings();
    const defaultTestChannelId =
      settings.discordTestChannelId || (process.env.channelid_to_test_in || '').trim() || null;
    const botToken = process.env.DISCORD_BOT_TOKEN;
    if (!botToken) {
      res.json({
        configured: false,
        guilds: [],
        defaultGuildId: settings.defaultGuildId || null,
        defaultTestChannelId,
      });
      return;
    }
    const guilds = await listBotGuilds(botToken);
    const preferredGuild = settings.defaultGuildId || (process.env.DISCORD_GUILD_ID || '').trim();
    const defaultGuildId =
      (preferredGuild && guilds.some((g) => g.id === preferredGuild) ? preferredGuild : null) ??
      (guilds.length === 1 ? guilds[0].id : preferredGuild || null);
    res.json({ configured: true, guilds, defaultGuildId, defaultTestChannelId });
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

  app.get('/api/discord/members', requireWebAdminAuth, async (req: Request, res: Response) => {
    const botToken = (process.env.DISCORD_BOT_TOKEN || '').trim();
    if (!botToken) {
      res.json({ configured: false, members: [] });
      return;
    }

    const requestedGuild =
      typeof req.query.guildId === 'string' && req.query.guildId.trim()
        ? req.query.guildId.trim()
        : await resolveDefaultDiscordGuildId(botToken);
    if (!requestedGuild || !/^\d{15,25}$/.test(requestedGuild)) {
      res.json({ configured: true, members: [] });
      return;
    }

    const query = typeof req.query.query === 'string' ? req.query.query.trim().slice(0, 40) : '';
    const result = await listGuildMembers({
      guildId: requestedGuild,
      botToken,
      query,
      limit: 100,
    });
    res.json({
      configured: true,
      guildId: requestedGuild,
      ...result,
    });
  });

  app.get(
    '/api/discord/channels/:channelId/messages',
    requireWebAdminAuth,
    async (req: Request, res: Response) => {
      const botToken = (process.env.DISCORD_BOT_TOKEN || '').trim();
      if (!botToken) {
        res.status(503).json({
          error: 'DISCORD_BOT_TOKEN is not configured on the server.',
        });
        return;
      }

      const channelId = String(req.params.channelId || '').trim();
      if (!/^\d{15,25}$/.test(channelId)) {
        res.status(400).json({ error: 'Invalid Discord channel ID.' });
        return;
      }

      const rawBefore =
        typeof req.query.before === 'string' ? req.query.before.trim() : '';
      if (rawBefore && !/^\d{15,25}$/.test(rawBefore)) {
        res.status(400).json({ error: 'Invalid pagination cursor.' });
        return;
      }

      const parsedLimit = Number(req.query.limit ?? 100);
      const limit = Number.isFinite(parsedLimit)
        ? Math.max(1, Math.min(100, Math.round(parsedLimit)))
        : 100;

      const result = await listChannelMessages({
        channelId,
        botToken,
        limit,
        before: rawBefore || null,
      });

      if (!result.ok) {
        res.status(502).json({ error: result.error });
        return;
      }

      res.json(result);
    }
  );

  app.post('/api/discord/send-message', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const botToken = (process.env.DISCORD_BOT_TOKEN || '').trim();
      if (!botToken) {
        res.status(503).json({
          error: 'DISCORD_BOT_TOKEN is not configured on the server.',
        });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
      if (!/^\d{15,25}$/.test(channelId)) {
        res.status(400).json({ error: 'Select a valid Discord channel.' });
        return;
      }

      const rawGuildId = typeof body.guildId === 'string' ? body.guildId.trim() : '';
      if (rawGuildId && !/^\d{15,25}$/.test(rawGuildId)) {
        res.status(400).json({ error: 'Invalid Discord server ID.' });
        return;
      }
      const guildId = rawGuildId || (await resolveDefaultDiscordGuildId(botToken));

      const rawContent = typeof body.content === 'string' ? body.content : '';
      if (!rawContent.trim()) {
        res.status(400).json({ error: 'Message content cannot be empty.' });
        return;
      }
      if (rawContent.length > 2000) {
        res.status(400).json({
          error: 'Discord messages cannot exceed 2,000 characters.',
        });
        return;
      }

      const characterId =
        typeof body.characterId === 'string' && body.characterId.trim()
          ? body.characterId.trim()
          : null;
      const character = characterId ? await getCharacter(characterId) : null;
      if (characterId && !character) {
        res.status(404).json({ error: 'Selected character was not found.' });
        return;
      }

      const requestedUsername =
        typeof body.username === 'string' ? body.username.trim().slice(0, 80) : '';
      const username = requestedUsername || (character ? character.name.slice(0, 80) : '');
      if (!username) {
        res.status(400).json({ error: 'Enter a display name for the bot message.' });
        return;
      }

      const rawAvatar =
        typeof body.avatarUrl === 'string' ? body.avatarUrl.trim() : '';

      let effectiveAvatarUrl: string | null = null;
      let avatarCharId: string | null = null;
      let avatarVersion: string | null = null;

      if (!rawAvatar) {
        if (character && body.useCharacterAvatar !== false) {
          effectiveAvatarUrl = character.avatar_url;
          avatarCharId = character.id;
          avatarVersion = character.updated_at;
        }
      } else if (character && rawAvatar === (character.avatar_url || '').trim()) {
        effectiveAvatarUrl = character.avatar_url;
        avatarCharId = character.id;
        avatarVersion = character.updated_at;
      } else if (/^data:image\//i.test(rawAvatar)) {
        res.status(400).json({
          error:
            'Custom one-off avatars must use a public https:// image URL (or pick a saved character with an uploaded avatar).',
        });
        return;
      } else {
        const checked = validatePublicAvatarHttpUrl(rawAvatar);
        if (!checked.ok) {
          res.status(400).json({ error: checked.error });
          return;
        }
        effectiveAvatarUrl = checked.url;
      }

      const muteReplies =
        typeof body.muteReplies === 'boolean'
          ? body.muteReplies
          : body.linkToCharacter === true
            ? false
            : true;
      const linkToCharacter = Boolean(!muteReplies && character);

      const sent = await sendDiscordWebhookMessage({
        channelId,
        guildId,
        username,
        avatarUrl: effectiveAvatarUrl,
        avatarVersion,
        characterId: linkToCharacter ? character!.id : avatarCharId,
        content: rawContent,
        botToken,
        recordForReplies: linkToCharacter,
      });

      if (!sent.ok) {
        await appendActivityLog({
          level: 'warn',
          source: 'webhook',
          title: `Web message failed (${username})`,
          detail: sent.error,
          channel_id: channelId,
          character_name: username,
        });
        res.status(502).json({ error: sent.error });
        return;
      }

      if (muteReplies) {
        await markMessageRepliesMuted(sent.messageId);
      }

      await appendActivityLog({
        level: 'info',
        source: 'webhook',
        title: `Web message sent as ${username}`,
        detail: `${rawContent.trim().slice(0, 160)}${muteReplies ? ' [AI replies muted]' : ''}`,
        channel_id: channelId,
        character_name: username,
      });

      res.json({
        ok: true,
        messageId: sent.messageId,
        channelId,
        guildId,
        username,
        muteReplies,
        linkedCharacterId: linkToCharacter ? character!.id : null,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/discord/broadcast', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const botToken = (process.env.DISCORD_BOT_TOKEN || '').trim();
      if (!botToken) {
        res.status(503).json({
          error: 'DISCORD_BOT_TOKEN is not configured on the server.',
        });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const rawGuildId = typeof body.guildId === 'string' ? body.guildId.trim() : '';
      if (rawGuildId && !/^\d{15,25}$/.test(rawGuildId)) {
        res.status(400).json({ error: 'Invalid Discord server ID.' });
        return;
      }
      const guildId = rawGuildId || (await resolveDefaultDiscordGuildId(botToken));

      const rawMentionUserId =
        typeof body.mentionUserId === 'string' ? body.mentionUserId.trim() : '';
      if (rawMentionUserId && !/^\d{15,25}$/.test(rawMentionUserId)) {
        res.status(400).json({ error: 'Mention user ID must be a valid Discord user ID.' });
        return;
      }

      const rawContent = typeof body.content === 'string' ? body.content : '';
      let finalContent = rawContent.trim();
      if (rawMentionUserId) {
        const mentionTag = `<@${rawMentionUserId}>`;
        const alreadyMentions =
          finalContent.includes(mentionTag) || finalContent.includes(`<@!${rawMentionUserId}>`);
        if (!alreadyMentions) {
          finalContent = finalContent ? `${mentionTag} ${finalContent}` : mentionTag;
        }
      }

      if (!finalContent) {
        res.status(400).json({
          error: 'Enter a message or select a user to mention.',
        });
        return;
      }
      if (finalContent.length > 2000) {
        res.status(400).json({
          error: 'Discord messages cannot exceed 2,000 characters.',
        });
        return;
      }

      // Resolve target channels (explicit list OR all text channels in server)
      let targetChannelIds: string[] = [];
      if (body.allChannels === true) {
        if (!guildId) {
          res.status(400).json({ error: 'Select a Discord server to broadcast to all channels.' });
          return;
        }
        const serverChannels = await listGuildTextChannels(guildId, botToken);
        targetChannelIds = serverChannels.map((c) => c.id);
      } else if (Array.isArray(body.channelIds)) {
        const seen = new Set<string>();
        for (const item of body.channelIds) {
          const cid = typeof item === 'string' ? item.trim() : '';
          if (!/^\d{15,25}$/.test(cid)) {
            res.status(400).json({ error: 'All target channel IDs must be valid Discord channel IDs.' });
            return;
          }
          if (!seen.has(cid)) {
            seen.add(cid);
            targetChannelIds.push(cid);
          }
        }
      }

      if (targetChannelIds.length === 0) {
        res.status(400).json({ error: 'Select at least one Discord channel to send to.' });
        return;
      }

      // Resolve target senders (All Characters, chosen Character IDs, single character, or custom persona)
      interface BroadcastSender {
        characterId: string | null;
        username: string;
        avatarUrl: string | null;
        avatarVersion: string | null;
      }
      const targetSenders: BroadcastSender[] = [];

      if (body.allCharacters === true || (Array.isArray(body.characterIds) && body.characterIds.length > 0)) {
        const allChars = await listCharacters(guildId);
        if (body.allCharacters === true) {
          for (const ch of allChars) {
            targetSenders.push({
              characterId: ch.id,
              username: ch.name.slice(0, 80),
              avatarUrl: ch.avatar_url,
              avatarVersion: ch.updated_at,
            });
          }
        } else {
          const byId = new Map(allChars.map((c) => [c.id, c]));
          const seenCharIds = new Set<string>();
          for (const rawId of body.characterIds as unknown[]) {
            const cid = typeof rawId === 'string' ? rawId.trim() : '';
            if (!cid || seenCharIds.has(cid)) continue;
            seenCharIds.add(cid);
            const found = byId.get(cid) ?? (await getCharacter(cid));
            if (!found) {
              res.status(404).json({ error: `Character ${cid} was not found.` });
              return;
            }
            targetSenders.push({
              characterId: found.id,
              username: found.name.slice(0, 80),
              avatarUrl: found.avatar_url,
              avatarVersion: found.updated_at,
            });
          }
        }

        if (targetSenders.length === 0) {
          res.status(400).json({ error: 'No saved characters found for this server.' });
          return;
        }
      } else {
        const singleCharId =
          typeof body.characterId === 'string' && body.characterId.trim()
            ? body.characterId.trim()
            : null;
        const character = singleCharId ? await getCharacter(singleCharId) : null;
        if (singleCharId && !character) {
          res.status(404).json({ error: 'Selected character was not found.' });
          return;
        }

        const requestedUsername =
          typeof body.username === 'string' ? body.username.trim().slice(0, 80) : '';
        const username = requestedUsername || (character ? character.name.slice(0, 80) : '');
        if (!username) {
          res.status(400).json({ error: 'Enter a display name for the bot message.' });
          return;
        }

        const rawAvatar =
          typeof body.avatarUrl === 'string' ? body.avatarUrl.trim() : '';
        let effectiveAvatarUrl: string | null = null;
        let avatarCharId: string | null = character ? character.id : null;
        let avatarVersion: string | null = character ? character.updated_at : null;

        if (!rawAvatar) {
          if (character && body.useCharacterAvatar !== false) {
            effectiveAvatarUrl = character.avatar_url;
          }
        } else if (character && rawAvatar === (character.avatar_url || '').trim()) {
          effectiveAvatarUrl = character.avatar_url;
        } else if (/^data:image\//i.test(rawAvatar)) {
          res.status(400).json({
            error:
              'Custom one-off avatars must use a public https:// image URL (or pick a saved character with an uploaded avatar).',
          });
          return;
        } else {
          const checked = validatePublicAvatarHttpUrl(rawAvatar);
          if (!checked.ok) {
            res.status(400).json({ error: checked.error });
            return;
          }
          effectiveAvatarUrl = checked.url;
          avatarCharId = null;
          avatarVersion = null;
        }

        targetSenders.push({
          characterId: avatarCharId,
          username,
          avatarUrl: effectiveAvatarUrl,
          avatarVersion,
        });
      }

      const totalPlanned = targetChannelIds.length * targetSenders.length;
      const MAX_BROADCAST_DISPATCHES = 100;
      if (totalPlanned > MAX_BROADCAST_DISPATCHES) {
        res.status(400).json({
          error: `Batch too large (${totalPlanned} messages: ${targetSenders.length} senders × ${targetChannelIds.length} channels). Keep broadcasts under ${MAX_BROADCAST_DISPATCHES} messages per send.`,
        });
        return;
      }

      const muteReplies =
        typeof body.muteReplies === 'boolean'
          ? body.muteReplies
          : body.linkToCharacter === true
            ? false
            : true;

      const sentResults: Array<{
        channelId: string;
        messageId: string;
        username: string;
        characterId: string | null;
      }> = [];
      const errors: Array<{ channelId: string; username: string; error: string }> = [];

      // Process channels in bounded parallel batches (3 at a time), keeping sender order inside each channel
      const CHANNEL_CONCURRENCY = 3;
      for (let i = 0; i < targetChannelIds.length; i += CHANNEL_CONCURRENCY) {
        const chunk = targetChannelIds.slice(i, i + CHANNEL_CONCURRENCY);
        await Promise.all(
          chunk.map(async (cid) => {
            for (let sIdx = 0; sIdx < targetSenders.length; sIdx++) {
              const sender = targetSenders[sIdx];
              const linkToChar = Boolean(!muteReplies && sender.characterId);
              const sent = await sendDiscordWebhookMessage({
                channelId: cid,
                guildId,
                username: sender.username,
                avatarUrl: sender.avatarUrl,
                avatarVersion: sender.avatarVersion,
                characterId: sender.characterId,
                content: finalContent,
                botToken,
                recordForReplies: linkToChar,
              });
              if (sent.ok) {
                sentResults.push({
                  channelId: cid,
                  messageId: sent.messageId,
                  username: sender.username,
                  characterId: sender.characterId,
                });
              } else {
                errors.push({
                  channelId: cid,
                  username: sender.username,
                  error: sent.error,
                });
              }
              if (sIdx < targetSenders.length - 1) {
                await new Promise((r) => setTimeout(r, 120));
              }
            }
          })
        );
      }

      if (muteReplies && sentResults.length > 0) {
        await markMessageRepliesMuted(sentResults.map((r) => r.messageId));
      }

      await appendActivityLog({
        level: sentResults.length === 0 ? 'warn' : 'info',
        source: 'webhook',
        title: `Broadcast sent ${sentResults.length}/${totalPlanned} messages`,
        detail: `${targetSenders.length} sender(s) × ${targetChannelIds.length} channel(s): "${finalContent.slice(0, 120)}"${muteReplies ? ' [AI replies muted]' : ''}`,
        channel_id: targetChannelIds.length === 1 ? targetChannelIds[0] : null,
        character_name:
          targetSenders.length === 1
            ? targetSenders[0].username
            : `${targetSenders.length} characters`,
      });

      if (sentResults.length === 0 && errors.length > 0) {
        res.status(502).json({
          ok: false,
          error: errors[0].error,
          totalAttempted: totalPlanned,
          sentCount: 0,
          failedCount: errors.length,
          errors,
        });
        return;
      }

      res.json({
        ok: true,
        totalAttempted: totalPlanned,
        sentCount: sentResults.length,
        failedCount: errors.length,
        muteReplies,
        results: sentResults,
        errors,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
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
        .filter(Boolean);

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
        appearance,
        backstory,
        answer_length,
        nsfw_enabled: Boolean(body.nsfw_enabled),
        speaking_style:
          typeof body.speaking_style === 'string'
            ? body.speaking_style.trim()
            : '',
        example_dialogue:
          typeof body.example_dialogue === 'string'
            ? body.example_dialogue.trim()
            : '',
        custom_instructions:
          typeof body.custom_instructions === 'string'
            ? body.custom_instructions.trim()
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
        patch.personality_traits = traitsRaw.map((t) => t.trim()).filter(Boolean);
      }
      if (VALID_GENDERS.has(body.gender as CharacterGender)) {
        patch.gender = body.gender;
      }
      if (typeof body.appearance === 'string' && body.appearance.trim()) {
        patch.appearance = body.appearance.trim();
      }
      if (typeof body.backstory === 'string' && body.backstory.trim()) {
        patch.backstory = body.backstory.trim();
      }
      if (VALID_LENGTHS.has(body.answer_length as AnswerLength)) {
        patch.answer_length = body.answer_length;
      }
      if (typeof body.nsfw_enabled === 'boolean') {
        patch.nsfw_enabled = body.nsfw_enabled;
      }
      if (typeof body.speaking_style === 'string') {
        patch.speaking_style = body.speaking_style.trim();
      }
      if (typeof body.example_dialogue === 'string') {
        patch.example_dialogue = body.example_dialogue.trim();
      }
      if (typeof body.custom_instructions === 'string') {
        patch.custom_instructions = body.custom_instructions.trim();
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
      const status = /TOKENHARBOR_API_KEY|ELECTRONHUB_API_KEY/i.test(msg) ? 503 : 500;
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
      const status = /TOKENHARBOR_API_KEY|ELECTRONHUB_API_KEY/i.test(msg) ? 503 : 500;
      res.status(status).json({ error: msg });
    }
  });

  // Character Debate Arena (Web Studio + Optional Discord Channel Broadcast + /halt)
  app.get('/api/debate/active', requireWebAdminAuth, async (_req: Request, res: Response) => {
    try {
      const debates = await listActiveDebateSessions();
      res.json({ debates });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/debate/halt', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const debateId = typeof body.debateId === 'string' && body.debateId.trim() ? body.debateId.trim() : null;
      const channelId =
        typeof body.discordChannelId === 'string' && body.discordChannelId.trim()
          ? body.discordChannelId.trim()
          : typeof body.channelId === 'string' && body.channelId.trim()
            ? body.channelId.trim()
            : null;
      const scopeKey =
        typeof body.scopeKey === 'string' && body.scopeKey.trim()
          ? body.scopeKey.trim()
          : channelId
            ? `channel:${channelId}`
            : null;

      const haltedSessions = await requestDebateHalt({
        debateId,
        channelId,
        scopeKey,
        haltedBy: 'Web Studio',
      });

      res.json({
        ok: true,
        haltedCount: haltedSessions.length,
        haltedSessions,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/debate', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const characterAId = typeof body.characterAId === 'string' ? body.characterAId : '';
      const characterBId = typeof body.characterBId === 'string' ? body.characterBId : '';
      const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
      const settings = await getAppSettings();
      const rounds = clampDebateRounds(
        body.rounds,
        settings.debateMaxRounds,
        settings.debateDefaultRounds
      );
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
              `**Topic:** ${topic}\n*${rounds} round${rounds === 1 ? '' : 's'} · Launched from Studio · Use \`/halt\` to stop early*`,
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
        channelId: discordChannelId,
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
        const summaryBanner = result.halted
          ? `🛑 **Debate Halted** — **${result.characterA.name}** vs **${result.characterB.name}** stopped by **${result.haltedBy || 'Moderator'}** (${result.turns.length} turns · ${result.totalLatencyMs}ms).`
          : `🏁 **Debate Concluded** — **${result.characterA.name}** vs **${result.characterB.name}** (${result.turns.length} turns · ${result.totalLatencyMs}ms).`;
        await sendChannelReplyMessage({
          channelId: discordChannelId,
          content: summaryBanner,
          botToken,
        });
      }

      res.json(result);
    } catch (err) {
      const msg = (err as Error).message;
      const status = /TOKENHARBOR_API_KEY|ELECTRONHUB_API_KEY/i.test(msg)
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
      const settings = await getAppSettings();
      const totalRounds = clampDebateRounds(
        body.totalRounds,
        settings.debateMaxRounds,
        settings.debateDefaultRounds
      );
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
      const debateId =
        typeof body.debateId === 'string' && body.debateId.trim()
          ? body.debateId.trim()
          : crypto.randomUUID();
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

      if (announceOpener) {
        await startDebateSession({
          id: debateId,
          scopeKey,
          channelId: discordChannelId,
          characterAName: characterA.name,
          characterBName: characterB.name,
          topic,
          totalRounds,
        });
      } else {
        await updateDebateSessionRound(debateId, round);
      }

      const preHalt = await isDebateHalted(debateId, scopeKey);
      if (preHalt.halted) {
        res.json({ halted: true, haltedBy: preHalt.haltedBy, debateId });
        return;
      }

      const botToken = process.env.DISCORD_BOT_TOKEN;
      if (announceOpener && discordChannelId && botToken) {
        await sendChannelReplyMessage({
          channelId: discordChannelId,
          content:
            `🎙️ **Character Debate** — **${characterA.name}** vs **${characterB.name}**\n` +
            `**Topic:** ${topic}\n*${totalRounds} round${totalRounds === 1 ? '' : 's'} · Launched from Studio · Use \`/halt\` to stop early*`,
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

      const postHalt = await isDebateHalted(debateId, scopeKey);
      if (postHalt.halted) {
        res.json({ halted: true, haltedBy: postHalt.haltedBy, debateId });
        return;
      }

      await updateDebateSessionRound(debateId, round, transcript.length + 1);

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

      res.json({ turn, debateId, halted: false });
    } catch (err) {
      const msg = (err as Error).message;
      const status = /TOKENHARBOR_API_KEY|ELECTRONHUB_API_KEY/i.test(msg) ? 503 : 500;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/debate/finalize', requireWebAdminAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const debateId = typeof body.debateId === 'string' && body.debateId.trim() ? body.debateId.trim() : null;
      const halted = Boolean(body.halted);
      const haltedBy = typeof body.haltedBy === 'string' && body.haltedBy.trim() ? body.haltedBy.trim() : null;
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

      if (debateId) {
        await finishDebateSession(debateId, halted ? 'halted' : 'completed', haltedBy);
      }

      const botToken = process.env.DISCORD_BOT_TOKEN;
      if (discordChannelId && botToken) {
        const banner = halted
          ? `🛑 **Debate Halted** — **${characterA.name}** vs **${characterB.name}** stopped${haltedBy ? ` by **${haltedBy}**` : ''} (${turns.length} turns · ${totalLatencyMs}ms).`
          : `🏁 **Debate Concluded** — **${characterA.name}** vs **${characterB.name}** (${turns.length} turns · ${totalLatencyMs}ms).`;
        await sendChannelReplyMessage({
          channelId: discordChannelId,
          content: banner,
          botToken,
        });
      }

      await appendActivityLog({
        level: 'info',
        source: discordChannelId ? 'webhook' : 'system',
        title: halted
          ? `Debate halted: ${characterA.name} vs ${characterB.name}`
          : `Debate: ${characterA.name} vs ${characterB.name}`,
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

  // Serverless continuation webhook for long multi-round Discord debates (>3 min)
  app.post('/api/discord/debate-continue', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const debateId = typeof body.debateId === 'string' ? body.debateId.trim() : '';
      const ts = Number(body.ts);
      const sig = typeof body.sig === 'string' ? body.sig.trim() : '';

      if (!verifyDebateContinuation(debateId, ts, sig)) {
        res.status(401).json({ error: 'Invalid or expired debate continuation signature.' });
        return;
      }

      const task = resumeDiscordDebateChunk(debateId).catch(async (err) => {
        await appendActivityLog({
          level: 'error',
          source: 'system',
          title: 'Debate continuation worker error',
          detail: (err as Error).message || 'Unknown error resuming debate chunk',
        });
      });

      waitUntil(task);
      res.status(202).json({ ok: true, accepted: true, debateId });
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
