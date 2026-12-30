import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActivityLogEntry,
  ActivityLogLevel,
  ActivityLogSource,
  AppSettings,
  ChannelWebhookRecord,
  Character,
  CharacterCreateInput,
  CharacterDraft,
  CharacterRef,
  DebateCheckpoint,
  DebateSessionState,
  FactCategory,
  MemoryFact,
  MemoryMessage,
  MemoryState,
  WebhookMessageRecord,
} from '../core/types.js';
import { estimateTokens, isNearDuplicateFact } from '../core/memoryEngine.js';
import { DEFAULT_APP_SETTINGS, sanitizeAppSettings } from '../core/settings.js';

export type StorageMode = 'supabase' | 'local-file' | 'memory';

interface LocalStoreData {
  characters: Character[];
  drafts: CharacterDraft[];
  channelWebhooks: ChannelWebhookRecord[];
  webhookMessages: WebhookMessageRecord[];
  memoryStates: MemoryState[];
  memoryMessages: MemoryMessage[];
  memoryFacts: MemoryFact[];
  activityLogs?: ActivityLogEntry[];
  settings?: AppSettings;
  debateSessions?: DebateSessionState[];
  debateCheckpoints?: DebateCheckpoint[];
  mutedReplyMessageIds?: string[];
}

const DEFAULT_SEED_CHARACTERS: Character[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    creator_user_id: 'system-seed',
    creator_username: 'HarborCord',
    guild_id: null,
    name: 'Kaelen Voss',
    avatar_url: '/src/assets/images/avatar_kaelen_1797275100430.jpg',
    personality_traits: ['tactical', 'dry-humored', 'observant', 'loyal'],
    gender: 'Male',
    appearance: 'Charcoal field jacket, scarred knuckles, silver-rimmed tactical visor.',
    backstory:
      'Former orbital relay archivist who now tracks rogue signals across fractured Discord servers.',
    answer_length: 'medium',
    nsfw_enabled: false,
    speaking_style: 'Crisp, grounded, slightly deadpan; uses short pauses before sharp observations.',
    example_dialogue: 'User: Are we safe here?\nKaelen Voss: Safe is a strong word. Quiet, maybe. Keep your channel encrypted.',
    custom_instructions: 'Remember user names and tactical commitments carefully.',
    discord_role_id: null,
    is_public: true,
    created_at: new Date('2026-12-01T10:00:00.000Z').toISOString(),
    updated_at: new Date('2026-12-01T10:00:00.000Z').toISOString(),
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    creator_user_id: 'system-seed',
    creator_username: 'HarborCord',
    guild_id: null,
    name: 'Seraphina Vale',
    avatar_url: '/src/assets/images/avatar_seraphina_1797275097932.jpg',
    personality_traits: ['curious', 'theatrical', 'warm', 'enigmatic'],
    gender: 'Female',
    appearance: 'Emerald velvet coat, brass pocket astrolabe, ink-stained fingers.',
    backstory:
      'A Victorian chronomancer-alchemist cataloging memories inside glass vials in a candlelit conservatory.',
    answer_length: 'medium',
    nsfw_enabled: false,
    speaking_style: 'Vivid sensory metaphors, playful curiosity, gentle warmth.',
    example_dialogue: 'User: What are you brewing?\nSeraphina Vale: Something between starlight and Earl Grey. Tell me what you wish to remember.',
    custom_instructions: 'Occasionally reference her brass astrolabe or tea when thinking.',
    discord_role_id: null,
    is_public: true,
    created_at: new Date('2026-12-02T10:00:00.000Z').toISOString(),
    updated_at: new Date('2026-12-02T10:00:00.000Z').toISOString(),
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    creator_user_id: 'system-seed',
    creator_username: 'HarborCord',
    guild_id: null,
    name: 'Riku Tanaka',
    avatar_url: '/src/assets/images/avatar_riku_1797275097899.jpg',
    personality_traits: ['chill', 'attentive', 'witty', 'protective'],
    gender: 'Male',
    appearance: 'Black linen apron, rolled sleeves, steam rising behind a cedarwood counter.',
    backstory:
      'Runs an after-hours Tokyo ramen counter that only opens after midnight for weary travelers and night owls.',
    answer_length: 'short',
    nsfw_enabled: false,
    speaking_style: 'Relaxed, punchy, comforting; treats every conversation like a midnight bowl.',
    example_dialogue: 'User: Rough day.\nRiku Tanaka: Seat at the corner is yours. Extra chashu or extra silence?',
    custom_instructions: 'Keep replies concise and warm like a late-night bartender/chef.',
    discord_role_id: null,
    is_public: true,
    created_at: new Date('2026-12-03T10:00:00.000Z').toISOString(),
    updated_at: new Date('2026-12-03T10:00:00.000Z').toISOString(),
  },
];

let supabaseClient: SupabaseClient | null = null;
let cachedMode: StorageMode | null = null;
let inMemoryStore: LocalStoreData | null = null;

const LOCAL_DATA_FILE = path.resolve(process.cwd(), '.data', 'harborcord-store.json');

function createInitialStore(): LocalStoreData {
  return {
    characters: [...DEFAULT_SEED_CHARACTERS],
    drafts: [],
    channelWebhooks: [],
    webhookMessages: [],
    memoryStates: [],
    memoryMessages: [],
    memoryFacts: [],
    activityLogs: [],
    settings: { ...DEFAULT_APP_SETTINGS },
    debateSessions: [],
    debateCheckpoints: [],
    mutedReplyMessageIds: [],
  };
}

export function getStorageMode(): StorageMode {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return 'supabase';
  }
  if (cachedMode) return cachedMode;
  try {
    const dir = path.dirname(LOCAL_DATA_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.accessSync(dir, fs.constants.W_OK);
    cachedMode = 'local-file';
    return 'local-file';
  } catch {
    cachedMode = 'memory';
    return 'memory';
  }
}

export function normalizeSupabaseUrl(raw: string): string {
  const cleaned = raw.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) {
    throw new Error('SUPABASE_URL is empty.');
  }
  if (/^postgres(ql)?:\/\//i.test(cleaned)) {
    throw new Error(
      'SUPABASE_URL must be your HTTPS Project URL (https://<project-ref>.supabase.co), not the Postgres database URI.'
    );
  }
  const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('SUPABASE_URL is not a valid URL (expected https://<project-ref>.supabase.co).');
  }

  // Handle pasted Supabase Dashboard URLs: https://supabase.com/dashboard/project/<ref>/...
  if (/^(app\.)?supabase\.com$/i.test(parsed.hostname)) {
    const dashMatch = parsed.pathname.match(/\/(?:dashboard\/)?project\/([a-z0-9]+)/i);
    if (dashMatch?.[1]) {
      return `https://${dashMatch[1]}.supabase.co`;
    }
  }

  // Strip any accidental trailing path like /rest/v1, /auth/v1, or /
  return parsed.origin;
}

function detectSupabaseKeyRole(key: string): string | null {
  if (key.startsWith('sb_publishable_')) return 'anon';
  if (key.startsWith('sb_secret_')) return 'service_role';
  const parts = key.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
        role?: string;
      };
      return typeof payload.role === 'string' ? payload.role : null;
    } catch {
      return null;
    }
  }
  return null;
}

function getSupabase(): SupabaseClient {
  if (!supabaseClient) {
    const rawUrl = process.env.SUPABASE_URL;
    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '')
      .trim()
      .replace(/^["']|["']$/g, '');
    if (!rawUrl || !key) {
      throw new Error('Supabase credentials are not configured.');
    }
    const role = detectSupabaseKeyRole(key);
    if (role === 'anon' || role === 'authenticated') {
      throw new Error(
        "SUPABASE_SERVICE_ROLE_KEY is set to a public 'anon' / publishable key. Replace it in Vercel with your secret 'service_role' (or 'sb_secret_...') key from Supabase Project Settings → API."
      );
    }
    const url = normalizeSupabaseUrl(rawUrl);
    supabaseClient = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return supabaseClient;
}

function readLocalStore(): LocalStoreData {
  const mode = getStorageMode();
  if (mode === 'memory') {
    if (!inMemoryStore) {
      inMemoryStore = createInitialStore();
    }
    return inMemoryStore;
  }

  try {
    if (!fs.existsSync(LOCAL_DATA_FILE)) {
      const initial = createInitialStore();
      writeLocalStore(initial);
      return initial;
    }
    const raw = fs.readFileSync(LOCAL_DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalStoreData>;
    const seedAvatars = new Map(
      DEFAULT_SEED_CHARACTERS.map((s) => [s.id, s.avatar_url])
    );
    const characters = (parsed.characters ?? [...DEFAULT_SEED_CHARACTERS]).map(
      (c) =>
        !c.avatar_url && seedAvatars.get(c.id)
          ? { ...c, avatar_url: seedAvatars.get(c.id)! }
          : c
    );
    return {
      characters,
      drafts: parsed.drafts ?? [],
      channelWebhooks: parsed.channelWebhooks ?? [],
      webhookMessages: parsed.webhookMessages ?? [],
      memoryStates: parsed.memoryStates ?? [],
      memoryMessages: parsed.memoryMessages ?? [],
      memoryFacts: parsed.memoryFacts ?? [],
      activityLogs: parsed.activityLogs ?? [],
      settings: sanitizeAppSettings(parsed.settings, DEFAULT_APP_SETTINGS),
      debateSessions: parsed.debateSessions ?? [],
      debateCheckpoints: parsed.debateCheckpoints ?? [],
    };
  } catch {
    if (!inMemoryStore) inMemoryStore = createInitialStore();
    return inMemoryStore;
  }
}

function writeLocalStore(data: LocalStoreData): void {
  const mode = getStorageMode();
  if (mode === 'memory') {
    inMemoryStore = data;
    return;
  }
  const dir = path.dirname(LOCAL_DATA_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpFile = `${LOCAL_DATA_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpFile, LOCAL_DATA_FILE);
}

export async function checkDatabaseHealth(): Promise<{
  mode: StorageMode;
  ok: boolean;
  error?: string;
}> {
  const mode = getStorageMode();
  if (mode !== 'supabase') {
    return { mode, ok: true };
  }
  try {
    const { error } = await getSupabase().from('characters').select('id').limit(1);
    if (error) {
      return { mode, ok: false, error: error.message };
    }
    return { mode, ok: true };
  } catch (err) {
    return { mode, ok: false, error: (err as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Characters CRUD
// ---------------------------------------------------------------------------

const CHARACTER_REFS_CACHE_TTL_MS = 60_000;
const characterRefsCache = new Map<string, { refs: CharacterRef[]; fetchedAt: number }>();

export function invalidateCharacterRefsCache(): void {
  characterRefsCache.clear();
}

export async function listCharacterRefs(guildId?: string | null): Promise<CharacterRef[]> {
  const cacheKey = guildId || '__all__';
  if (getStorageMode() === 'supabase') {
    const now = Date.now();
    const cached = characterRefsCache.get(cacheKey);
    if (cached && now - cached.fetchedAt < CHARACTER_REFS_CACHE_TTL_MS) {
      return cached.refs;
    }
    let query = getSupabase()
      .from('characters')
      .select('id, guild_id, name, discord_role_id, created_at, updated_at')
      .order('created_at', { ascending: false });
    if (guildId) {
      query = query.or(`guild_id.eq.${guildId},guild_id.is.null`);
    }
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const refs = (data ?? []) as CharacterRef[];
    characterRefsCache.set(cacheKey, { refs, fetchedAt: now });
    return refs;
  }

  const store = readLocalStore();
  return [...store.characters]
    .filter((c) => !guildId || c.guild_id === guildId || c.guild_id === null)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .map((c) => ({
      id: c.id,
      guild_id: c.guild_id,
      name: c.name,
      discord_role_id: c.discord_role_id,
      created_at: c.created_at,
      updated_at: c.updated_at,
    }));
}

export async function getCharacterAvatarRecord(
  id: string
): Promise<Pick<Character, 'id' | 'avatar_url' | 'updated_at'> | null> {
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('characters')
      .select('id, avatar_url, updated_at')
      .eq('id', id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return (data as Pick<Character, 'id' | 'avatar_url' | 'updated_at'> | null) ?? null;
  }

  const store = readLocalStore();
  const found = store.characters.find((c) => c.id === id);
  if (!found) return null;
  return {
    id: found.id,
    avatar_url: found.avatar_url,
    updated_at: found.updated_at,
  };
}

export async function listCharacters(guildId?: string | null): Promise<Character[]> {
  if (getStorageMode() === 'supabase') {
    let query = getSupabase()
      .from('characters')
      .select('*')
      .order('created_at', { ascending: false });
    if (guildId) {
      query = query.or(`guild_id.eq.${guildId},guild_id.is.null`);
    }
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    return (data ?? []) as Character[];
  }

  const store = readLocalStore();
  return [...store.characters]
    .filter((c) => !guildId || c.guild_id === guildId || c.guild_id === null)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

export async function getCharacter(id: string): Promise<Character | null> {
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('characters')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return (data as Character | null) ?? null;
  }

  const store = readLocalStore();
  return store.characters.find((c) => c.id === id) ?? null;
}

export async function findCharacterByName(
  name: string,
  guildId?: string | null
): Promise<Character | null> {
  const target = name.trim().toLowerCase();
  if (!target) return null;
  const refs = await listCharacterRefs(guildId);
  const matched =
    refs.find((c) => c.name.trim().toLowerCase() === target) ??
    refs.find((c) => c.name.trim().toLowerCase().includes(target)) ??
    null;
  if (!matched) return null;
  return getCharacter(matched.id);
}

export async function createCharacter(
  input: CharacterCreateInput & { discord_role_id?: string | null }
): Promise<Character> {
  const now = new Date().toISOString();
  const record: Character = {
    id: crypto.randomUUID(),
    creator_user_id: input.creator_user_id ?? 'dashboard-user',
    creator_username: input.creator_username ?? 'User',
    guild_id: input.guild_id ?? null,
    name: input.name.trim(),
    avatar_url: input.avatar_url?.trim() || null,
    personality_traits: input.personality_traits.map((t) => t.trim()).filter(Boolean),
    gender: input.gender,
    appearance: input.appearance.trim(),
    backstory: input.backstory.trim(),
    answer_length: input.answer_length,
    nsfw_enabled: Boolean(input.nsfw_enabled),
    speaking_style: input.speaking_style?.trim() ?? '',
    example_dialogue: input.example_dialogue?.trim() ?? '',
    custom_instructions: input.custom_instructions?.trim() ?? '',
    discord_role_id: input.discord_role_id ?? null,
    is_public: input.is_public ?? true,
    created_at: now,
    updated_at: now,
  };

  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('characters')
      .insert(record)
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    invalidateCharacterRefsCache();
    return data as Character;
  }

  const store = readLocalStore();
  store.characters.unshift(record);
  writeLocalStore(store);
  invalidateCharacterRefsCache();
  return record;
}

export async function updateCharacter(
  id: string,
  patch: Partial<CharacterCreateInput> & { discord_role_id?: string | null }
): Promise<Character | null> {
  const existing = await getCharacter(id);
  if (!existing) return null;

  const updated: Character = {
    ...existing,
    ...patch,
    name: patch.name !== undefined ? patch.name.trim() : existing.name,
    avatar_url:
      patch.avatar_url !== undefined ? patch.avatar_url?.trim() || null : existing.avatar_url,
    personality_traits:
      patch.personality_traits !== undefined
        ? patch.personality_traits.map((t) => t.trim()).filter(Boolean)
        : existing.personality_traits,
    appearance: patch.appearance !== undefined ? patch.appearance.trim() : existing.appearance,
    backstory: patch.backstory !== undefined ? patch.backstory.trim() : existing.backstory,
    speaking_style:
      patch.speaking_style !== undefined ? patch.speaking_style.trim() : existing.speaking_style,
    example_dialogue:
      patch.example_dialogue !== undefined ? patch.example_dialogue.trim() : existing.example_dialogue,
    custom_instructions:
      patch.custom_instructions !== undefined
        ? patch.custom_instructions.trim()
        : existing.custom_instructions,
    updated_at: new Date().toISOString(),
  };

  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('characters')
      .update(updated)
      .eq('id', id)
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    invalidateCharacterRefsCache();
    return data as Character;
  }

  const store = readLocalStore();
  const idx = store.characters.findIndex((c) => c.id === id);
  if (idx >= 0) {
    store.characters[idx] = updated;
    writeLocalStore(store);
  }
  invalidateCharacterRefsCache();
  return updated;
}

export async function deleteCharacter(id: string): Promise<boolean> {
  if (getStorageMode() === 'supabase') {
    const { error } = await getSupabase().from('characters').delete().eq('id', id);
    if (error) throw new Error(error.message);
    invalidateCharacterRefsCache();
    return true;
  }

  const store = readLocalStore();
  const before = store.characters.length;
  store.characters = store.characters.filter((c) => c.id !== id);
  store.memoryStates = store.memoryStates.filter((s) => s.character_id !== id);
  store.memoryMessages = store.memoryMessages.filter((m) => m.character_id !== id);
  store.memoryFacts = store.memoryFacts.filter((f) => f.character_id !== id);
  store.webhookMessages = store.webhookMessages.filter((w) => w.character_id !== id);
  writeLocalStore(store);
  invalidateCharacterRefsCache();
  return store.characters.length < before;
}

export async function seedStarterCharacters(): Promise<{
  inserted: Character[];
  total: number;
}> {
  const existing = await listCharacterRefs();
  const existingNames = new Set(existing.map((c) => c.name.trim().toLowerCase()));
  const missing = DEFAULT_SEED_CHARACTERS.filter(
    (s) => !existingNames.has(s.name.trim().toLowerCase())
  );

  if (missing.length === 0) {
    return { inserted: [], total: existing.length };
  }

  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('characters')
      .upsert(missing, { onConflict: 'id' })
      .select('*');
    if (error) throw new Error(error.message);
    invalidateCharacterRefsCache();
    const inserted = (data ?? []) as Character[];
    return { inserted, total: existing.length + inserted.length };
  }

  const store = readLocalStore();
  store.characters.push(...missing);
  writeLocalStore(store);
  invalidateCharacterRefsCache();
  return { inserted: missing, total: store.characters.length };
}

export function getSeedAvatarPathForCharacter(
  char: Pick<Character, 'id' | 'avatar_url'>
): string | null {
  const candidate = char.avatar_url || DEFAULT_SEED_CHARACTERS.find((s) => s.id === char.id)?.avatar_url || null;
  if (!candidate || !candidate.startsWith('/src/assets/images/')) return null;
  const filename = path.basename(candidate);
  return path.resolve(process.cwd(), 'src', 'assets', 'images', filename);
}

// ---------------------------------------------------------------------------
// 2-Page Character Drafts
// ---------------------------------------------------------------------------

export async function createCharacterDraft(
  draft: Omit<CharacterDraft, 'id' | 'created_at' | 'expires_at'>
): Promise<CharacterDraft> {
  const now = Date.now();
  const record: CharacterDraft = {
    ...draft,
    id: crypto.randomUUID(),
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 30 * 60 * 1000).toISOString(),
  };

  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('character_drafts')
      .insert(record)
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    return data as CharacterDraft;
  }

  const store = readLocalStore();
  store.drafts = store.drafts.filter((d) => Date.parse(d.expires_at) > now);
  store.drafts.push(record);
  writeLocalStore(store);
  return record;
}

export async function getCharacterDraft(id: string): Promise<CharacterDraft | null> {
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('character_drafts')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return (data as CharacterDraft | null) ?? null;
  }

  const store = readLocalStore();
  const found = store.drafts.find((d) => d.id === id) ?? null;
  if (found && Date.parse(found.expires_at) < Date.now()) {
    return null;
  }
  return found;
}

export async function deleteCharacterDraft(id: string): Promise<void> {
  if (getStorageMode() === 'supabase') {
    await getSupabase().from('character_drafts').delete().eq('id', id);
    return;
  }

  const store = readLocalStore();
  store.drafts = store.drafts.filter((d) => d.id !== id);
  writeLocalStore(store);
}

// ---------------------------------------------------------------------------
// Channel Webhooks & Message-to-Character Routing
// ---------------------------------------------------------------------------

export async function getChannelWebhook(
  channelId: string
): Promise<ChannelWebhookRecord | null> {
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('channel_webhooks')
      .select('*')
      .eq('channel_id', channelId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return (data as ChannelWebhookRecord | null) ?? null;
  }

  const store = readLocalStore();
  return store.channelWebhooks.find((w) => w.channel_id === channelId) ?? null;
}

export async function upsertChannelWebhook(
  record: Omit<ChannelWebhookRecord, 'created_at' | 'updated_at'>
): Promise<ChannelWebhookRecord> {
  const now = new Date().toISOString();
  const existing = await getChannelWebhook(record.channel_id);
  const full: ChannelWebhookRecord = {
    ...record,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };

  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('channel_webhooks')
      .upsert(full, { onConflict: 'channel_id' })
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    return data as ChannelWebhookRecord;
  }

  const store = readLocalStore();
  const idx = store.channelWebhooks.findIndex((w) => w.channel_id === record.channel_id);
  if (idx >= 0) store.channelWebhooks[idx] = full;
  else store.channelWebhooks.push(full);
  writeLocalStore(store);
  return full;
}

export async function recordWebhookMessage(
  discordMessageId: string,
  channelId: string,
  characterId: string
): Promise<void> {
  const row: WebhookMessageRecord = {
    discord_message_id: discordMessageId,
    channel_id: channelId,
    character_id: characterId,
    created_at: new Date().toISOString(),
  };

  if (getStorageMode() === 'supabase') {
    await getSupabase().from('webhook_messages').upsert(row, {
      onConflict: 'discord_message_id',
    });
    return;
  }

  const store = readLocalStore();
  store.webhookMessages = store.webhookMessages
    .filter((w) => w.discord_message_id !== discordMessageId)
    .slice(-500);
  store.webhookMessages.push(row);
  writeLocalStore(store);
}

export async function getWebhookMessageCharacter(
  discordMessageId: string
): Promise<string | null> {
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('webhook_messages')
      .select('character_id')
      .eq('discord_message_id', discordMessageId)
      .maybeSingle();
    if (error) return null;
    return (data as { character_id: string } | null)?.character_id ?? null;
  }

  const store = readLocalStore();
  return (
    store.webhookMessages.find((w) => w.discord_message_id === discordMessageId)?.character_id ??
    null
  );
}

const MUTED_REPLIES_ROW_ID = 'muted_reply_messages';
const MUTED_REPLIES_SENTINEL_ID = '00000000-0000-4000-8000-00000000ff02';
const MUTED_REPLIES_SENTINEL_USER = '__harborcord_muted_replies__';
const MAX_MUTED_REPLY_IDS = 500;
let mutedReplyCache: { ids: Set<string>; fetchedAt: number } | null = null;

async function readMutedReplyIds(): Promise<string[]> {
  if (getStorageMode() !== 'supabase') {
    const store = readLocalStore();
    return Array.isArray(store.mutedReplyMessageIds) ? store.mutedReplyMessageIds : [];
  }

  try {
    const sb = getSupabase();
    const { data, error } = await sb
      .from('app_settings')
      .select('settings')
      .eq('id', MUTED_REPLIES_ROW_ID)
      .maybeSingle();

    if (!error && data?.settings && Array.isArray((data.settings as { ids?: unknown }).ids)) {
      return (data.settings as { ids: unknown[] }).ids
        .map((x) => String(x || '').trim())
        .filter(Boolean);
    }

    const { data: fallbackRow } = await sb
      .from('character_drafts')
      .select('appearance')
      .eq('id', MUTED_REPLIES_SENTINEL_ID)
      .eq('user_id', MUTED_REPLIES_SENTINEL_USER)
      .maybeSingle();

    if (fallbackRow?.appearance) {
      const parsed = JSON.parse(String(fallbackRow.appearance)) as { ids?: unknown };
      if (Array.isArray(parsed.ids)) {
        return parsed.ids.map((x) => String(x || '').trim()).filter(Boolean);
      }
    }
  } catch {
    // Non-fatal
  }

  return mutedReplyCache ? Array.from(mutedReplyCache.ids) : [];
}

export async function markMessageRepliesMuted(
  discordMessageIds: string | string[]
): Promise<void> {
  const incoming = (Array.isArray(discordMessageIds) ? discordMessageIds : [discordMessageIds])
    .map((id) => id.trim())
    .filter(Boolean);
  if (incoming.length === 0) return;

  const existing = await readMutedReplyIds();
  const incomingSet = new Set(incoming);
  const nextIds = [...incoming, ...existing.filter((id) => !incomingSet.has(id))].slice(
    0,
    MAX_MUTED_REPLY_IDS
  );
  mutedReplyCache = { ids: new Set(nextIds), fetchedAt: Date.now() };

  if (getStorageMode() !== 'supabase') {
    const store = readLocalStore();
    store.mutedReplyMessageIds = nextIds;
    writeLocalStore(store);
    return;
  }

  const nowIso = new Date().toISOString();
  const sb = getSupabase();
  const { error } = await sb.from('app_settings').upsert(
    {
      id: MUTED_REPLIES_ROW_ID,
      settings: { ids: nextIds },
      updated_at: nowIso,
    },
    { onConflict: 'id' }
  );

  if (error) {
    await sb.from('character_drafts').upsert(
      {
        id: MUTED_REPLIES_SENTINEL_ID,
        user_id: MUTED_REPLIES_SENTINEL_USER,
        username: 'muted_replies',
        guild_id: null,
        channel_id: null,
        avatar_url: null,
        name: 'HarborCord Muted Reply IDs',
        personality_traits: [],
        gender: 'Other',
        appearance: JSON.stringify({ ids: nextIds }),
        created_at: nowIso,
        expires_at: '2099-01-01T00:00:00.000Z',
      },
      { onConflict: 'id' }
    );
  }
}

export async function isMessageRepliesMuted(discordMessageId: string): Promise<boolean> {
  const cleanId = discordMessageId.trim();
  if (!cleanId) return false;

  if (mutedReplyCache?.ids.has(cleanId)) {
    return true;
  }

  const now = Date.now();
  if (mutedReplyCache && now - mutedReplyCache.fetchedAt < 3_000) {
    return false;
  }

  const ids = await readMutedReplyIds();
  mutedReplyCache = { ids: new Set(ids), fetchedAt: now };
  return mutedReplyCache.ids.has(cleanId);
}

// ---------------------------------------------------------------------------
// 3-Tier Working Memory Persistence
// ---------------------------------------------------------------------------

export async function getMemoryState(
  characterId: string,
  scopeKey: string
): Promise<MemoryState> {
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('memory_states')
      .select('*')
      .eq('character_id', characterId)
      .eq('scope_key', scopeKey)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (data) return data as MemoryState;
  } else {
    const store = readLocalStore();
    const found = store.memoryStates.find(
      (s) => s.character_id === characterId && s.scope_key === scopeKey
    );
    if (found) return found;
  }

  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    character_id: characterId,
    scope_key: scopeKey,
    rolling_summary: '',
    summary_tokens: 0,
    total_turns: 0,
    last_consolidated_at: null,
    updated_at: now,
  };
}

export async function upsertMemoryState(state: MemoryState): Promise<MemoryState> {
  const next: MemoryState = {
    ...state,
    summary_tokens: estimateTokens(state.rolling_summary),
    updated_at: new Date().toISOString(),
  };

  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('memory_states')
      .upsert(next, { onConflict: 'character_id,scope_key' })
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    return data as MemoryState;
  }

  const store = readLocalStore();
  const idx = store.memoryStates.findIndex(
    (s) => s.character_id === next.character_id && s.scope_key === next.scope_key
  );
  if (idx >= 0) store.memoryStates[idx] = next;
  else store.memoryStates.push(next);
  writeLocalStore(store);
  return next;
}

export async function listActiveWorkingMessages(
  characterId: string,
  scopeKey: string
): Promise<MemoryMessage[]> {
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('memory_messages')
      .select('*')
      .eq('character_id', characterId)
      .eq('scope_key', scopeKey)
      .eq('is_archived', false)
      .order('created_at', { ascending: true });
    if (error) throw new Error(error.message);
    return (data ?? []) as MemoryMessage[];
  }

  const store = readLocalStore();
  return store.memoryMessages
    .filter(
      (m) => m.character_id === characterId && m.scope_key === scopeKey && !m.is_archived
    )
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

export async function listAllScopeMessages(
  scopeKey: string,
  limit = 60
): Promise<MemoryMessage[]> {
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('memory_messages')
      .select('*')
      .eq('scope_key', scopeKey)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw new Error(error.message);
    return ((data ?? []) as MemoryMessage[]).reverse();
  }

  const store = readLocalStore();
  return store.memoryMessages
    .filter((m) => m.scope_key === scopeKey)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    .slice(-limit);
}

export async function appendMemoryMessage(
  msg: Omit<MemoryMessage, 'id' | 'token_count' | 'is_archived' | 'created_at'> & {
    created_at?: string;
  }
): Promise<MemoryMessage> {
  const row: MemoryMessage = {
    ...msg,
    id: crypto.randomUUID(),
    token_count: estimateTokens(msg.content),
    is_archived: false,
    created_at: msg.created_at ?? new Date().toISOString(),
  };

  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('memory_messages')
      .insert(row)
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    return data as MemoryMessage;
  }

  const store = readLocalStore();
  store.memoryMessages.push(row);
  // Keep local store bounded across long simulations
  if (store.memoryMessages.length > 600) {
    store.memoryMessages = store.memoryMessages.slice(-450);
  }
  writeLocalStore(store);
  return row;
}

export async function hasProcessedDiscordMessage(
  discordMessageId: string
): Promise<boolean> {
  if (!discordMessageId) return false;
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('memory_messages')
      .select('id')
      .eq('discord_message_id', discordMessageId)
      .limit(1);
    if (error) return false;
    return Array.isArray(data) && data.length > 0;
  }
  const store = readLocalStore();
  return store.memoryMessages.some((m) => m.discord_message_id === discordMessageId);
}

const MAX_ARCHIVED_MESSAGES_PER_SCOPE = 30;

export async function archiveMemoryMessages(
  messageIds: string[],
  scopeContext?: { characterId: string; scopeKey: string }
): Promise<void> {
  if (messageIds.length === 0) return;

  if (getStorageMode() === 'supabase') {
    const { error } = await getSupabase()
      .from('memory_messages')
      .update({ is_archived: true })
      .in('id', messageIds);
    if (error) throw new Error(error.message);

    // Prune older archived messages beyond MAX_ARCHIVED_MESSAGES_PER_SCOPE so DB stays bounded
    if (scopeContext) {
      const { data: archived } = await getSupabase()
        .from('memory_messages')
        .select('id')
        .eq('character_id', scopeContext.characterId)
        .eq('scope_key', scopeContext.scopeKey)
        .eq('is_archived', true)
        .order('created_at', { ascending: false })
        .range(MAX_ARCHIVED_MESSAGES_PER_SCOPE, MAX_ARCHIVED_MESSAGES_PER_SCOPE + 100);

      const staleIds = ((archived ?? []) as Array<{ id: string }>).map((r) => r.id);
      if (staleIds.length > 0) {
        await getSupabase().from('memory_messages').delete().in('id', staleIds);
      }
    }
    return;
  }

  const idSet = new Set(messageIds);
  const store = readLocalStore();
  store.memoryMessages = store.memoryMessages.map((m) =>
    idSet.has(m.id) ? { ...m, is_archived: true } : m
  );

  if (scopeContext) {
    const scopeArchived = store.memoryMessages
      .filter(
        (m) =>
          m.character_id === scopeContext.characterId &&
          m.scope_key === scopeContext.scopeKey &&
          m.is_archived
      )
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));

    if (scopeArchived.length > MAX_ARCHIVED_MESSAGES_PER_SCOPE) {
      const pruneIds = new Set(
        scopeArchived.slice(MAX_ARCHIVED_MESSAGES_PER_SCOPE).map((m) => m.id)
      );
      store.memoryMessages = store.memoryMessages.filter((m) => !pruneIds.has(m.id));
    }
  }

  writeLocalStore(store);
}

export async function listMemoryFacts(
  characterId: string,
  scopeKey: string
): Promise<MemoryFact[]> {
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('memory_facts')
      .select('*')
      .eq('character_id', characterId)
      .eq('scope_key', scopeKey)
      .order('importance', { ascending: false });
    if (error) throw new Error(error.message);
    return (data ?? []) as MemoryFact[];
  }

  const store = readLocalStore();
  return store.memoryFacts
    .filter((f) => f.character_id === characterId && f.scope_key === scopeKey)
    .sort((a, b) => b.importance - a.importance);
}

export async function addMemoryFacts(
  characterId: string,
  scopeKey: string,
  facts: Array<{ fact_text: string; category: FactCategory; importance: number }>
): Promise<MemoryFact[]> {
  if (facts.length === 0) return [];
  const existing = await listMemoryFacts(characterId, scopeKey);
  const seenTexts = existing.map((f) => f.fact_text);

  const now = new Date().toISOString();
  const toInsert: MemoryFact[] = [];
  for (const f of facts) {
    const trimmed = f.fact_text.trim().slice(0, 220);
    if (trimmed.length < 6) continue;
    if (isNearDuplicateFact(trimmed, seenTexts)) continue;
    seenTexts.push(trimmed);
    toInsert.push({
      id: crypto.randomUUID(),
      character_id: characterId,
      scope_key: scopeKey,
      fact_text: trimmed,
      category: f.category,
      importance: Math.max(1, Math.min(10, Math.round(f.importance))),
      token_count: estimateTokens(trimmed),
      access_count: 1,
      last_accessed_at: now,
      created_at: now,
    });
  }

  if (toInsert.length === 0) return [];

  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('memory_facts')
      .insert(toInsert)
      .select('*');
    if (error) throw new Error(error.message);
    return (data ?? []) as MemoryFact[];
  }

  const store = readLocalStore();
  store.memoryFacts.push(...toInsert);
  writeLocalStore(store);
  return toInsert;
}

export async function deleteMemoryFacts(factIds: string[]): Promise<void> {
  if (factIds.length === 0) return;

  if (getStorageMode() === 'supabase') {
    const { error } = await getSupabase().from('memory_facts').delete().in('id', factIds);
    if (error) throw new Error(error.message);
    return;
  }

  const idSet = new Set(factIds);
  const store = readLocalStore();
  store.memoryFacts = store.memoryFacts.filter((f) => !idSet.has(f.id));
  writeLocalStore(store);
}

export async function touchFactsAccessed(factIds: string[]): Promise<void> {
  if (factIds.length === 0) return;
  const now = new Date().toISOString();

  if (getStorageMode() === 'supabase') {
    const { data } = await getSupabase()
      .from('memory_facts')
      .select('id, access_count')
      .in('id', factIds);

    const rows = (data ?? []) as Array<{ id: string; access_count: number }>;
    await Promise.all(
      rows.map((row) =>
        getSupabase()
          .from('memory_facts')
          .update({ access_count: (row.access_count ?? 1) + 1, last_accessed_at: now })
          .eq('id', row.id)
      )
    );
    return;
  }

  const idSet = new Set(factIds);
  const store = readLocalStore();
  store.memoryFacts = store.memoryFacts.map((f) =>
    idSet.has(f.id)
      ? { ...f, access_count: f.access_count + 1, last_accessed_at: now }
      : f
  );
  writeLocalStore(store);
}

export async function clearCharacterMemory(
  characterId: string,
  scopeKey: string
): Promise<void> {
  if (getStorageMode() === 'supabase') {
    await getSupabase()
      .from('memory_messages')
      .delete()
      .eq('character_id', characterId)
      .eq('scope_key', scopeKey);
    await getSupabase()
      .from('memory_facts')
      .delete()
      .eq('character_id', characterId)
      .eq('scope_key', scopeKey);
    await getSupabase()
      .from('memory_states')
      .delete()
      .eq('character_id', characterId)
      .eq('scope_key', scopeKey);
    return;
  }

  const store = readLocalStore();
  store.memoryMessages = store.memoryMessages.filter(
    (m) => !(m.character_id === characterId && m.scope_key === scopeKey)
  );
  store.memoryFacts = store.memoryFacts.filter(
    (f) => !(f.character_id === characterId && f.scope_key === scopeKey)
  );
  store.memoryStates = store.memoryStates.filter(
    (s) => !(s.character_id === characterId && s.scope_key === scopeKey)
  );
  writeLocalStore(store);
}

export async function listActiveMemoryScopes(): Promise<
  Array<{ character_id: string; scope_key: string }>
> {
  if (getStorageMode() === 'supabase') {
    const { data, error } = await getSupabase()
      .from('memory_states')
      .select('character_id, scope_key')
      .limit(50);
    if (error) return [];
    return (data ?? []) as Array<{ character_id: string; scope_key: string }>;
  }

  const store = readLocalStore();
  return store.memoryStates.map((s) => ({
    character_id: s.character_id,
    scope_key: s.scope_key,
  }));
}

export async function listScopesForCharacter(
  characterId: string
): Promise<string[]> {
  const scopeSet = new Set<string>(['sim:main-channel']);

  if (getStorageMode() === 'supabase') {
    const [statesRes, msgsRes] = await Promise.all([
      getSupabase()
        .from('memory_states')
        .select('scope_key')
        .eq('character_id', characterId),
      getSupabase()
        .from('memory_messages')
        .select('scope_key')
        .eq('character_id', characterId)
        .limit(100),
    ]);
    for (const row of (statesRes.data ?? []) as Array<{ scope_key: string }>) {
      if (row.scope_key) scopeSet.add(row.scope_key);
    }
    for (const row of (msgsRes.data ?? []) as Array<{ scope_key: string }>) {
      if (row.scope_key) scopeSet.add(row.scope_key);
    }
    return Array.from(scopeSet);
  }

  const store = readLocalStore();
  for (const s of store.memoryStates) {
    if (s.character_id === characterId) scopeSet.add(s.scope_key);
  }
  for (const m of store.memoryMessages) {
    if (m.character_id === characterId) scopeSet.add(m.scope_key);
  }
  return Array.from(scopeSet);
}

// ---------------------------------------------------------------------------
// Activity & Error Diagnostics Logs
// ---------------------------------------------------------------------------

const LOG_SENTINEL_USER_ID = '__harborcord_log__';
const MAX_ACTIVITY_LOGS = 80;

export async function appendActivityLog(input: {
  level: ActivityLogLevel;
  source: ActivityLogSource;
  title: string;
  detail?: string;
  channel_id?: string | null;
  character_name?: string | null;
  latency_ms?: number | null;
}): Promise<void> {
  const entry: ActivityLogEntry = {
    id: crypto.randomUUID(),
    level: input.level,
    source: input.source,
    title: input.title.slice(0, 180),
    detail: (input.detail ?? '').slice(0, 1200),
    channel_id: input.channel_id ?? null,
    character_name: input.character_name ?? null,
    latency_ms: input.latency_ms ?? null,
    created_at: new Date().toISOString(),
  };

  try {
    if (getStorageMode() === 'supabase') {
      const sb = getSupabase();
      const { error } = await sb.from('activity_logs').insert(entry);
      if (!error) return;

      // Fallback when user hasn't run updated schema.sql yet: persist in character_drafts
      const packed = JSON.stringify({
        detail: entry.detail,
        character_name: entry.character_name,
        latency_ms: entry.latency_ms,
      });
      await sb.from('character_drafts').insert({
        id: entry.id,
        user_id: LOG_SENTINEL_USER_ID,
        username: entry.level,
        guild_id: entry.source,
        channel_id: entry.channel_id,
        avatar_url: null,
        name: entry.title,
        personality_traits: entry.character_name ? [entry.character_name] : [],
        gender: 'Other',
        appearance: packed,
        created_at: entry.created_at,
        expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      });
      return;
    }

    const store = readLocalStore();
    const list = [entry, ...(store.activityLogs ?? [])].slice(0, MAX_ACTIVITY_LOGS);
    store.activityLogs = list;
    writeLocalStore(store);
  } catch {
    // Logging must never crash Discord event handling
  }
}

export async function listActivityLogs(limit = 60): Promise<ActivityLogEntry[]> {
  const safeLimit = Math.max(1, Math.min(100, limit));
  try {
    if (getStorageMode() === 'supabase') {
      const sb = getSupabase();
      const { data, error } = await sb
        .from('activity_logs')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(safeLimit);
      if (!error && data) {
        return data as ActivityLogEntry[];
      }

      const { data: draftRows } = await sb
        .from('character_drafts')
        .select('*')
        .eq('user_id', LOG_SENTINEL_USER_ID)
        .order('created_at', { ascending: false })
        .limit(safeLimit);

      return ((draftRows ?? []) as Array<Record<string, unknown>>).map((row) => {
        let parsed: { detail?: string; character_name?: string | null; latency_ms?: number | null } = {};
        try {
          parsed = JSON.parse(String(row.appearance || '{}'));
        } catch {
          parsed = { detail: String(row.appearance || '') };
        }
        return {
          id: String(row.id),
          level: (['info', 'warn', 'error'].includes(String(row.username))
            ? String(row.username)
            : 'info') as ActivityLogLevel,
          source: String(row.guild_id || 'system') as ActivityLogSource,
          title: String(row.name || ''),
          detail: parsed.detail ?? '',
          channel_id: row.channel_id ? String(row.channel_id) : null,
          character_name: parsed.character_name ?? null,
          latency_ms: typeof parsed.latency_ms === 'number' ? parsed.latency_ms : null,
          created_at: String(row.created_at),
        };
      });
    }

    const store = readLocalStore();
    return (store.activityLogs ?? []).slice(0, safeLimit);
  } catch {
    return [];
  }
}

export async function clearActivityLogs(): Promise<void> {
  try {
    if (getStorageMode() === 'supabase') {
      const sb = getSupabase();
      await sb.from('activity_logs').delete().neq('id', '00000000-0000-0000-0000-000000000000');
      await sb.from('character_drafts').delete().eq('user_id', LOG_SENTINEL_USER_ID);
      return;
    }
    const store = readLocalStore();
    store.activityLogs = [];
    writeLocalStore(store);
  } catch {
    // Non-fatal
  }
}

// ---------------------------------------------------------------------------
// Runtime Application Settings (Editable via Web Studio without Redeploy)
// ---------------------------------------------------------------------------

const SETTINGS_ROW_ID = 'default';
const SETTINGS_SENTINEL_ID = '00000000-0000-4000-8000-000000000099';
const SETTINGS_SENTINEL_USER = '__harborcord_settings__';
const SETTINGS_CACHE_TTL_MS = 4000;

let cachedSettings: { value: AppSettings; fetchedAt: number } | null = null;
let cachedPublicAppUrl = '';

export function getCachedPublicAppUrl(): string {
  return cachedPublicAppUrl || cachedSettings?.value.publicAppUrl || '';
}

export function invalidateSettingsCache(): void {
  cachedSettings = null;
}

export async function getAppSettings(): Promise<AppSettings> {
  if (getStorageMode() !== 'supabase') {
    const store = readLocalStore();
    const resolved = sanitizeAppSettings(store.settings, DEFAULT_APP_SETTINGS);
    cachedPublicAppUrl = resolved.publicAppUrl;
    return resolved;
  }

  const now = Date.now();
  if (cachedSettings && now - cachedSettings.fetchedAt < SETTINGS_CACHE_TTL_MS) {
    return cachedSettings.value;
  }

  try {
    const sb = getSupabase();
    const { data, error } = await sb
      .from('app_settings')
      .select('settings, updated_at')
      .eq('id', SETTINGS_ROW_ID)
      .maybeSingle();

    if (!error && data) {
      const merged = sanitizeAppSettings(
        { ...((data.settings as Record<string, unknown>) || {}), updated_at: data.updated_at },
        DEFAULT_APP_SETTINGS
      );
      cachedSettings = { value: merged, fetchedAt: now };
      cachedPublicAppUrl = merged.publicAppUrl;
      return merged;
    }

    // Fallback when app_settings table hasn't been migrated yet in Supabase
    const { data: fallbackRow } = await sb
      .from('character_drafts')
      .select('appearance, created_at')
      .eq('id', SETTINGS_SENTINEL_ID)
      .eq('user_id', SETTINGS_SENTINEL_USER)
      .maybeSingle();

    if (fallbackRow?.appearance) {
      try {
        const parsed = JSON.parse(String(fallbackRow.appearance)) as Record<string, unknown>;
        const merged = sanitizeAppSettings(parsed, DEFAULT_APP_SETTINGS);
        cachedSettings = { value: merged, fetchedAt: now };
        cachedPublicAppUrl = merged.publicAppUrl;
        return merged;
      } catch {
        // ignore invalid JSON
      }
    }
  } catch {
    // Non-fatal; return defaults
  }

  const fallback = { ...DEFAULT_APP_SETTINGS };
  cachedSettings = { value: fallback, fetchedAt: now };
  cachedPublicAppUrl = fallback.publicAppUrl;
  return fallback;
}

export async function saveAppSettings(
  patch: Partial<AppSettings> | Record<string, unknown>
): Promise<AppSettings> {
  const current = await getAppSettings();
  const next = sanitizeAppSettings(
    { ...patch, updated_at: new Date().toISOString() },
    current
  );
  cachedSettings = { value: next, fetchedAt: Date.now() };
  cachedPublicAppUrl = next.publicAppUrl;

  if (getStorageMode() === 'supabase') {
    const sb = getSupabase();
    const { error } = await sb.from('app_settings').upsert(
      {
        id: SETTINGS_ROW_ID,
        settings: next,
        updated_at: next.updated_at,
      },
      { onConflict: 'id' }
    );

    if (error) {
      // Transparent fallback in character_drafts if app_settings table is absent
      await sb.from('character_drafts').upsert(
        {
          id: SETTINGS_SENTINEL_ID,
          user_id: SETTINGS_SENTINEL_USER,
          username: 'settings',
          guild_id: null,
          channel_id: null,
          avatar_url: null,
          name: 'HarborCord Runtime Settings',
          personality_traits: [],
          gender: 'Other',
          appearance: JSON.stringify(next),
          created_at: next.updated_at,
          expires_at: '2099-01-01T00:00:00.000Z',
        },
        { onConflict: 'id' }
      );
    }
    return next;
  }

  const store = readLocalStore();
  store.settings = next;
  writeLocalStore(store);
  return next;
}

export async function resetAppSettings(): Promise<AppSettings> {
  invalidateSettingsCache();
  return saveAppSettings({
    ...DEFAULT_APP_SETTINGS,
    updated_at: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Active Debate Sessions & Cross-Instance /halt Signaling
// ---------------------------------------------------------------------------

const DEBATE_SENTINEL_USER = '__harborcord_debate__';
const DEBATE_CHECKPOINT_USER = '__harborcord_debate_ckpt__';
const DEFAULT_STALE_DEBATE_MS = 120_000;

async function getStaleDebateMs(overrideMs?: number): Promise<number> {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    return overrideMs;
  }
  try {
    const settings = await getAppSettings();
    return Math.max(
      DEFAULT_STALE_DEBATE_MS,
      settings.aiTimeoutMs * 2 + settings.debateDelayMs + 45_000
    );
  } catch {
    return DEFAULT_STALE_DEBATE_MS;
  }
}

function getSessionSilenceMs(session: DebateSessionState): number {
  const updatedMs = Date.parse(session.updated_at || session.started_at);
  if (!Number.isFinite(updatedMs)) return Number.POSITIVE_INFINITY;
  return Math.max(0, Date.now() - updatedMs);
}

function isSessionStale(session: DebateSessionState, staleMs = DEFAULT_STALE_DEBATE_MS): boolean {
  return getSessionSilenceMs(session) > staleMs;
}

function parseDebateFromDraftRow(row: Record<string, unknown>): DebateSessionState | null {
  try {
    const parsed = JSON.parse(String(row.appearance || '{}')) as DebateSessionState;
    if (!parsed?.id || !parsed?.scope_key) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveDebateCheckpoint(checkpoint: DebateCheckpoint): Promise<void> {
  const now = new Date().toISOString();
  const payload: DebateCheckpoint = { ...checkpoint, updatedAt: now };

  if (getStorageMode() === 'supabase') {
    const sb = getSupabase();
    const { data: existing } = await sb
      .from('character_drafts')
      .select('id')
      .eq('user_id', DEBATE_CHECKPOINT_USER)
      .eq('name', checkpoint.debateId)
      .maybeSingle();

    if (existing?.id) {
      await sb
        .from('character_drafts')
        .update({
          appearance: JSON.stringify(payload),
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        })
        .eq('id', existing.id);
    } else {
      await sb.from('character_drafts').insert({
        id: crypto.randomUUID(),
        user_id: DEBATE_CHECKPOINT_USER,
        username: 'checkpoint',
        guild_id: checkpoint.guildId ?? null,
        channel_id: checkpoint.channelId,
        avatar_url: null,
        name: checkpoint.debateId,
        personality_traits: ['checkpoint'],
        gender: 'Other',
        appearance: JSON.stringify(payload),
        created_at: now,
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      });
    }
    return;
  }

  const store = readLocalStore();
  const list = (store.debateCheckpoints ?? []).filter(
    (c) => c.debateId !== checkpoint.debateId
  );
  store.debateCheckpoints = [payload, ...list].slice(0, 20);
  writeLocalStore(store);
}

export async function getDebateCheckpoint(debateId: string): Promise<DebateCheckpoint | null> {
  if (!debateId) return null;
  if (getStorageMode() === 'supabase') {
    const sb = getSupabase();
    const { data } = await sb
      .from('character_drafts')
      .select('appearance')
      .eq('user_id', DEBATE_CHECKPOINT_USER)
      .eq('name', debateId)
      .maybeSingle();
    if (!data?.appearance) return null;
    try {
      return JSON.parse(String(data.appearance)) as DebateCheckpoint;
    } catch {
      return null;
    }
  }

  const store = readLocalStore();
  return (store.debateCheckpoints ?? []).find((c) => c.debateId === debateId) ?? null;
}

export async function deleteDebateCheckpoint(debateId: string): Promise<void> {
  if (!debateId) return;
  if (getStorageMode() === 'supabase') {
    await getSupabase()
      .from('character_drafts')
      .delete()
      .eq('user_id', DEBATE_CHECKPOINT_USER)
      .eq('name', debateId);
    return;
  }

  const store = readLocalStore();
  store.debateCheckpoints = (store.debateCheckpoints ?? []).filter(
    (c) => c.debateId !== debateId
  );
  writeLocalStore(store);
}

export async function startDebateSession(input: {
  id: string;
  scopeKey: string;
  channelId: string | null;
  characterAName: string;
  characterBName: string;
  topic: string;
  totalRounds: number;
}): Promise<DebateSessionState> {
  const now = new Date().toISOString();
  const session: DebateSessionState = {
    id: input.id,
    scope_key: input.scopeKey,
    channel_id: input.channelId,
    character_a_name: input.characterAName,
    character_b_name: input.characterBName,
    topic: input.topic.slice(0, 240),
    status: 'running',
    halt_requested: false,
    halted_by: null,
    current_round: 1,
    turns_completed: 0,
    total_rounds: input.totalRounds,
    started_at: now,
    updated_at: now,
  };

  if (getStorageMode() === 'supabase') {
    const sb = getSupabase();
    const { error } = await sb.from('debate_sessions').insert({
      id: session.id,
      scope_key: session.scope_key,
      channel_id: session.channel_id,
      character_a_name: session.character_a_name,
      character_b_name: session.character_b_name,
      topic: session.topic,
      status: session.status,
      halt_requested: session.halt_requested,
      halted_by: session.halted_by,
      current_round: session.current_round,
      total_rounds: session.total_rounds,
      started_at: session.started_at,
      updated_at: session.updated_at,
    });
    if (error) {
      await sb.from('character_drafts').insert({
        id: session.id,
        user_id: DEBATE_SENTINEL_USER,
        username: session.status,
        guild_id: null,
        channel_id: session.channel_id,
        avatar_url: null,
        name: session.scope_key,
        personality_traits: [session.character_a_name, session.character_b_name],
        gender: 'Other',
        appearance: JSON.stringify(session),
        created_at: now,
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      });
    }
    return session;
  }

  const store = readLocalStore();
  const existing = (store.debateSessions ?? []).filter(
    (s) => s.status === 'running' && !isSessionStale(s)
  );
  store.debateSessions = [session, ...existing].slice(0, 30);
  writeLocalStore(store);
  return session;
}

async function saveUpdatedDebateSession(session: DebateSessionState): Promise<void> {
  if (getStorageMode() === 'supabase') {
    const sb = getSupabase();
    const { data, error } = await sb
      .from('debate_sessions')
      .update({
        status: session.status,
        halt_requested: session.halt_requested,
        halted_by: session.halted_by,
        current_round: session.current_round,
        updated_at: session.updated_at,
      })
      .eq('id', session.id)
      .select('id');

    if (error || !data || data.length === 0) {
      await sb
        .from('character_drafts')
        .update({
          username: session.status,
          appearance: JSON.stringify(session),
        })
        .eq('id', session.id)
        .eq('user_id', DEBATE_SENTINEL_USER);
    }
    return;
  }

  const store = readLocalStore();
  store.debateSessions = (store.debateSessions ?? []).map((s) =>
    s.id === session.id ? session : s
  );
  writeLocalStore(store);
}

async function reconcileStaleDebateSession(session: DebateSessionState): Promise<void> {
  const now = new Date().toISOString();
  const silenceSec = Math.round(getSessionSilenceMs(session) / 1000);
  const runSec = Math.max(
    0,
    Math.round((Date.parse(session.updated_at || now) - Date.parse(session.started_at || now)) / 1000)
  );
  const updated: DebateSessionState = {
    ...session,
    status: 'halted',
    halt_requested: false,
    halted_by: 'Worker Timeout (no heartbeat)',
    updated_at: now,
  };

  let transitioned = false;

  if (getStorageMode() === 'supabase') {
    const sb = getSupabase();
    const { data, error } = await sb
      .from('debate_sessions')
      .update({
        status: updated.status,
        halted_by: updated.halted_by,
        updated_at: updated.updated_at,
      })
      .eq('id', session.id)
      .eq('status', 'running')
      .select('id');

    if (!error && data && data.length > 0) {
      transitioned = true;
    } else {
      const { data: fallbackUpdated } = await sb
        .from('character_drafts')
        .update({
          username: updated.status,
          appearance: JSON.stringify(updated),
        })
        .eq('id', session.id)
        .eq('user_id', DEBATE_SENTINEL_USER)
        .eq('username', 'running')
        .select('id');
      transitioned = Boolean(fallbackUpdated && fallbackUpdated.length > 0);
    }
  } else {
    const store = readLocalStore();
    const target = (store.debateSessions ?? []).find(
      (s) => s.id === session.id && s.status === 'running'
    );
    if (target) {
      transitioned = true;
      store.debateSessions = (store.debateSessions ?? []).map((s) =>
        s.id === session.id ? updated : s
      );
      writeLocalStore(store);
    }
  }

  if (transitioned) {
    await deleteDebateCheckpoint(session.id).catch(() => {});
    await appendActivityLog({
      level: 'error',
      source: 'system',
      title: `Debate stalled at Round ${session.current_round}/${session.total_rounds} (${session.character_a_name} vs ${session.character_b_name})`,
      detail:
        `Worker stopped sending heartbeats for ${silenceSec}s after running ${runSec}s ` +
        `(serverless execution limit reached or worker terminated mid-run). Session was automatically cleared.`,
      channel_id: session.channel_id,
      character_name: `${session.character_a_name} vs ${session.character_b_name}`,
      latency_ms: runSec * 1000,
    });
  }
}

export async function getDebateSessionById(id: string): Promise<DebateSessionState | null> {
  if (!id) return null;
  if (getStorageMode() === 'supabase') {
    const sb = getSupabase();
    const { data, error } = await sb
      .from('debate_sessions')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (!error && data) return data as DebateSessionState;

    const { data: fallbackRow } = await sb
      .from('character_drafts')
      .select('appearance')
      .eq('id', id)
      .eq('user_id', DEBATE_SENTINEL_USER)
      .maybeSingle();
    return fallbackRow ? parseDebateFromDraftRow(fallbackRow as Record<string, unknown>) : null;
  }

  const store = readLocalStore();
  return (store.debateSessions ?? []).find((s) => s.id === id) ?? null;
}

export async function listActiveDebateSessions(
  staleMsOverride?: number
): Promise<DebateSessionState[]> {
  const staleMs = await getStaleDebateMs(staleMsOverride);
  let candidates: DebateSessionState[] = [];

  if (getStorageMode() === 'supabase') {
    const sb = getSupabase();
    const { data, error } = await sb
      .from('debate_sessions')
      .select('*')
      .eq('status', 'running')
      .order('updated_at', { ascending: false })
      .limit(20);
    if (!error && data) {
      candidates = data as DebateSessionState[];
    } else {
      const { data: fallbackRows } = await sb
        .from('character_drafts')
        .select('appearance')
        .eq('user_id', DEBATE_SENTINEL_USER)
        .eq('username', 'running')
        .order('created_at', { ascending: false })
        .limit(20);

      candidates = ((fallbackRows ?? []) as Array<Record<string, unknown>>)
        .map(parseDebateFromDraftRow)
        .filter((s): s is DebateSessionState => Boolean(s && s.status === 'running'));
    }
  } else {
    const store = readLocalStore();
    candidates = (store.debateSessions ?? []).filter((s) => s.status === 'running');
  }

  const active: DebateSessionState[] = [];
  const stale: DebateSessionState[] = [];
  for (const session of candidates) {
    if (isSessionStale(session, staleMs)) {
      stale.push(session);
    } else {
      active.push(session);
    }
  }

  if (stale.length > 0) {
    await Promise.all(stale.map((s) => reconcileStaleDebateSession(s).catch(() => {})));
  }

  return active;
}

export async function getActiveDebateSession(params: {
  channelId?: string | null;
  scopeKey?: string | null;
}): Promise<DebateSessionState | null> {
  const active = await listActiveDebateSessions();
  return (
    active.find(
      (s) =>
        (params.scopeKey && s.scope_key === params.scopeKey) ||
        (params.channelId && s.channel_id === params.channelId)
    ) ?? null
  );
}

export async function updateDebateSessionRound(
  id: string,
  currentRound: number,
  turnsCompleted?: number
): Promise<void> {
  const existing = await getDebateSessionById(id);
  if (!existing || existing.status !== 'running') return;
  await saveUpdatedDebateSession({
    ...existing,
    current_round: currentRound,
    turns_completed:
      typeof turnsCompleted === 'number' ? turnsCompleted : existing.turns_completed ?? 0,
    updated_at: new Date().toISOString(),
  });
}

export async function isDebateHalted(
  debateId?: string | null,
  scopeKey?: string | null
): Promise<{ halted: boolean; haltedBy: string | null }> {
  if (debateId) {
    const session = await getDebateSessionById(debateId);
    if (session && (session.halt_requested || session.status === 'halted')) {
      return { halted: true, haltedBy: session.halted_by };
    }
    return { halted: false, haltedBy: null };
  }
  if (scopeKey) {
    const active = await listActiveDebateSessions();
    const match = active.find((s) => s.scope_key === scopeKey);
    if (match && match.halt_requested) {
      return { halted: true, haltedBy: match.halted_by };
    }
  }
  return { halted: false, haltedBy: null };
}

export async function requestDebateHalt(params: {
  debateId?: string | null;
  channelId?: string | null;
  scopeKey?: string | null;
  haltedBy: string;
}): Promise<DebateSessionState[]> {
  const now = new Date().toISOString();
  const active = await listActiveDebateSessions();
  const targets = active.filter((s) => {
    if (params.debateId) return s.id === params.debateId;
    if (params.scopeKey && s.scope_key === params.scopeKey) return true;
    if (params.channelId && s.channel_id === params.channelId) return true;
    return !params.scopeKey && !params.channelId;
  });

  const halted: DebateSessionState[] = [];
  for (const session of targets) {
    const updated: DebateSessionState = {
      ...session,
      status: 'halted',
      halt_requested: true,
      halted_by: params.haltedBy,
      updated_at: now,
    };
    await saveUpdatedDebateSession(updated);
    halted.push(updated);
  }
  return halted;
}

export async function finishDebateSession(
  id: string,
  status: 'completed' | 'halted',
  haltedBy?: string | null
): Promise<void> {
  const existing = await getDebateSessionById(id);
  if (!existing) return;
  await saveUpdatedDebateSession({
    ...existing,
    status: existing.halt_requested ? 'halted' : status,
    halted_by: existing.halted_by ?? haltedBy ?? null,
    updated_at: new Date().toISOString(),
  });
}
