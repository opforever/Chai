-- HarborCord Supabase PostgreSQL Schema
-- Run this SQL in your Supabase SQL Editor to initialize all tables and indexes.

create extension if not exists "pgcrypto";

-- 1. Custom AI Characters created by Discord users or on the dashboard
create table if not exists public.characters (
  id uuid primary key default gen_random_uuid(),
  creator_user_id text not null,
  creator_username text not null default 'User',
  guild_id text,
  name text not null,
  avatar_url text,
  personality_traits text[] not null default '{}',
  gender text not null check (gender in ('Male', 'Female', 'Non-binary', 'Other')),
  appearance text not null,
  backstory text not null,
  answer_length text not null default 'medium' check (answer_length in ('short', 'medium', 'long', 'very_long')),
  nsfw_enabled boolean not null default false,
  speaking_style text default '',
  example_dialogue text default '',
  custom_instructions text default '',
  discord_role_id text,
  is_public boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_characters_guild on public.characters (guild_id);
create index if not exists idx_characters_name_lower on public.characters (lower(name));
create index if not exists idx_characters_creator on public.characters (creator_user_id);

-- 2. Two-page Discord modal draft persistence (Page 1 -> Continue setup -> Page 2)
create table if not exists public.character_drafts (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  username text not null default 'User',
  guild_id text,
  channel_id text,
  avatar_url text,
  name text not null,
  personality_traits text[] not null default '{}',
  gender text not null,
  appearance text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '30 minutes')
);

create index if not exists idx_character_drafts_user on public.character_drafts (user_id);

-- 3. Channel webhook & message-to-character tracking for Discord reply/mention routing
create table if not exists public.channel_webhooks (
  channel_id text primary key,
  guild_id text,
  webhook_id text not null,
  webhook_token text not null,
  active_character_id uuid references public.characters(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.webhook_messages (
  discord_message_id text primary key,
  channel_id text not null,
  character_id uuid not null references public.characters(id) on delete cascade,
  created_at timestamptz not null default now()
);

create index if not exists idx_webhook_messages_channel on public.webhook_messages (channel_id, created_at desc);

-- 4. Bounded Working Memory State (Tier 2 Rolling Summary + Budget Tracking)
create table if not exists public.memory_states (
  id uuid primary key default gen_random_uuid(),
  character_id uuid not null references public.characters(id) on delete cascade,
  scope_key text not null, -- e.g. "channel:<channelId>" or "sim:<sessionId>"
  rolling_summary text not null default '',
  summary_tokens integer not null default 0,
  total_turns integer not null default 0,
  last_consolidated_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (character_id, scope_key)
);

-- 5. Working Memory Sliding Window Messages (Tier 1 Hot Buffer, strictly bounded)
create table if not exists public.memory_messages (
  id uuid primary key default gen_random_uuid(),
  character_id uuid not null references public.characters(id) on delete cascade,
  scope_key text not null,
  role text not null check (role in ('user', 'assistant')),
  author_id text not null,
  author_name text not null,
  content text not null,
  token_count integer not null default 0,
  discord_message_id text,
  reply_to_id text,
  is_archived boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_memory_messages_active
  on public.memory_messages (character_id, scope_key, is_archived, created_at asc);

-- 6. Extracted Episodic Long-Term Facts (Tier 3 Fact Store, strictly bounded per scope)
create table if not exists public.memory_facts (
  id uuid primary key default gen_random_uuid(),
  character_id uuid not null references public.characters(id) on delete cascade,
  scope_key text not null,
  fact_text text not null,
  category text not null default 'general' check (category in ('user_trait', 'relationship', 'event', 'preference', 'lore', 'general')),
  importance integer not null default 5 check (importance between 1 and 10),
  token_count integer not null default 0,
  access_count integer not null default 1,
  last_accessed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists idx_memory_facts_scope
  on public.memory_facts (character_id, scope_key, importance desc, last_accessed_at desc);

-- Updated-at trigger helper
create or replace function public.set_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists trg_characters_updated_at on public.characters;
create trigger trg_characters_updated_at
  before update on public.characters
  for each row execute function public.set_updated_at();

drop trigger if exists trg_memory_states_updated_at on public.memory_states;
create trigger trg_memory_states_updated_at
  before update on public.memory_states
  for each row execute function public.set_updated_at();

-- 7. Discord & AI Activity / Error Logs (for instant debugging in the Web Dashboard)
create table if not exists public.activity_logs (
  id uuid primary key default gen_random_uuid(),
  level text not null default 'info' check (level in ('info', 'warn', 'error')),
  source text not null default 'system',
  title text not null,
  detail text not null default '',
  channel_id text,
  character_name text,
  latency_ms integer,
  created_at timestamptz not null default now()
);

create index if not exists idx_activity_logs_created
  on public.activity_logs (created_at desc);

-- 8. Runtime Application Settings (changeable in Web Dashboard without redeploying)
create table if not exists public.app_settings (
  id text primary key,
  settings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- 9. Active Debate Sessions (supports cross-instance /halt on Vercel & Discord)
create table if not exists public.debate_sessions (
  id uuid primary key default gen_random_uuid(),
  scope_key text not null,
  channel_id text,
  character_a_name text not null,
  character_b_name text not null,
  topic text not null,
  status text not null default 'running' check (status in ('running', 'halted', 'completed')),
  halt_requested boolean not null default false,
  halted_by text,
  current_round integer not null default 1,
  total_rounds integer not null default 1,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_debate_sessions_scope
  on public.debate_sessions (scope_key, status, updated_at desc);

-- Enable RLS (Server uses service_role key; public anon access denied by default)
alter table public.characters enable row level security;
alter table public.character_drafts enable row level security;
alter table public.channel_webhooks enable row level security;
alter table public.webhook_messages enable row level security;
alter table public.memory_states enable row level security;
alter table public.memory_messages enable row level security;
alter table public.memory_facts enable row level security;
alter table public.activity_logs enable row level security;
alter table public.app_settings enable row level security;
alter table public.debate_sessions enable row level security;

-- Ensure service_role always has full privileges on public schema tables & sequences
grant usage on schema public to service_role;
grant all privileges on all tables in schema public to service_role;
grant all privileges on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
