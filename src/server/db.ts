import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActivityLogEntry,
  ActivityLogLevel,
  ActivityLogSource,
  ChannelWebhookRecord,
  Character,
  CharacterCreateInput,
  CharacterDraft,
  FactCategory,
  MemoryFact,
  MemoryMessage,
  MemoryState,
  WebhookMessageRecord,
} from '../core/types.js';
import { estimateTokens, isNearDuplicateFact } from '../core/memoryEngine.js';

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
  const list = await listCharacters(guildId);
  return (
    list.find((c) => c.name.trim().toLowerCase() === target) ??
    list.find((c) => c.name.trim().toLowerCase().includes(target)) ??
    null
  );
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
    return data as Character;
  }

  const store = readLocalStore();
  store.characters.unshift(record);
  writeLocalStore(store);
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
    return data as Character;
  }

  const store = readLocalStore();
  const idx = store.characters.findIndex((c) => c.id === id);
  if (idx >= 0) {
    store.characters[idx] = updated;
    writeLocalStore(store);
  }
  return updated;
}

export async function deleteCharacter(id: string): Promise<boolean> {
  if (getStorageMode() === 'supabase') {
    const { error } = await getSupabase().from('characters').delete().eq('id', id);
    if (error) throw new Error(error.message);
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
  return store.characters.length < before;
}

export async function seedStarterCharacters(): Promise<{
  inserted: Character[];
  total: number;
}> {
  const existing = await listCharacters();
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
    const inserted = (data ?? []) as Character[];
    return { inserted, total: existing.length + inserted.length };
  }

  const store = readLocalStore();
  store.characters.push(...missing);
  writeLocalStore(store);
  return { inserted: missing, total: store.characters.length };
}

export function getSeedAvatarPathForCharacter(char: Character): string | null {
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
