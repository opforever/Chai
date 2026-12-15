import { useMemo, useState } from 'react';
import { AtSign, Eye, MessageSquare, Pencil, Plus, Search, Sparkles, Trash2 } from 'lucide-react';
import { ANSWER_LENGTH_LABELS } from '../core/characterPrompt';
import type { Character } from '../core/types';
import { CharacterAvatar } from './CharacterAvatar';
import type { DiscordGuildOption } from './CharacterWizardModal';

interface CharactersViewProps {
  characters: Character[];
  loading: boolean;
  discordGuilds?: DiscordGuildOption[];
  onCreateNew: () => void;
  onSeedStarter?: () => Promise<void>;
  onSyncRole?: (char: Character) => Promise<void>;
  onInspect: (char: Character) => void;
  onEdit: (char: Character) => void;
  onDelete: (char: Character) => void;
  onChatWith: (char: Character) => void;
}

export function CharactersView({
  characters,
  loading,
  discordGuilds = [],
  onCreateNew,
  onSeedStarter,
  onSyncRole,
  onInspect,
  onEdit,
  onDelete,
  onChatWith,
}: CharactersViewProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'sfw' | 'nsfw'>('all');
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [seeding, setSeeding] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [expandedBackstories, setExpandedBackstories] = useState<Set<string>>(new Set());

  const toggleBackstory = (id: string) => {
    setExpandedBackstories((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return characters.filter((c) => {
      if (filter === 'sfw' && c.nsfw_enabled) return false;
      if (filter === 'nsfw' && !c.nsfw_enabled) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.creator_username.toLowerCase().includes(q) ||
        c.personality_traits.some((t) => t.toLowerCase().includes(q)) ||
        c.backstory.toLowerCase().includes(q)
      );
    });
  }, [characters, query, filter]);

  return (
    <div className="space-y-6">
      {/* Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by character, creator, trait, or lore..."
            aria-label="Search characters"
            className="w-full pl-10 pr-4 py-2 rounded-lg bg-slate-900 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
          />
        </div>

        <div className="flex items-center gap-3">
          <div
            className="flex items-center gap-1 p-1 rounded-lg bg-slate-900 border border-slate-800"
            role="group"
            aria-label="Content filter"
          >
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'sfw', label: 'SFW' },
                { id: 'nsfw', label: 'Mature' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  filter === tab.id
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Loading State */}
      {loading && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-56 rounded-xl bg-slate-900 border border-slate-800 animate-pulse"
            />
          ))}
        </div>
      )}

      {/* Empty State */}
      {!loading && filtered.length === 0 && (
        <div className="rounded-xl bg-slate-900 border border-slate-800 px-6 py-12 text-center space-y-3">
          <h3 className="text-base font-display font-semibold text-slate-200">
            {characters.length === 0
              ? 'No characters created yet'
              : 'No characters match your filter'}
          </h3>
          <p className="text-sm text-slate-400 max-w-md mx-auto">
            Create any custom AI character with its own appearance, personality traits, backstory,
            word limit, and persistent working memory.
          </p>
          <div className="pt-2 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={onCreateNew}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-sm font-medium text-white transition-colors"
            >
              <Plus className="w-4 h-4" />
              Create First Character
            </button>
            {characters.length === 0 && onSeedStarter && (
              <button
                type="button"
                disabled={seeding}
                onClick={async () => {
                  setSeeding(true);
                  try {
                    await onSeedStarter();
                  } finally {
                    setSeeding(false);
                  }
                }}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-sm font-medium text-slate-200 transition-colors"
              >
                <Sparkles className="w-4 h-4 text-indigo-400" />
                {seeding ? 'Loading Starters...' : 'Load 3 Starter Characters'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Character Roster */}
      {!loading && filtered.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {filtered.map((char) => {
            const isConfirming = confirmingDeleteId === char.id;
            return (
              <article
                key={char.id}
                className="rounded-xl bg-slate-900 border border-slate-800 p-5 flex flex-col justify-between gap-4 hover:border-slate-700 transition-colors"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <CharacterAvatar
                        name={char.name}
                        avatarUrl={char.avatar_url}
                        size="md"
                      />
                      <div className="min-w-0">
                        <h3 className="text-base font-display font-semibold text-slate-100 truncate">
                          {char.name}
                        </h3>
                        <p className="text-xs text-slate-400 truncate">
                          {char.gender}
                          <span aria-hidden="true"> · </span>
                          {ANSWER_LENGTH_LABELS[char.answer_length]}
                          {char.nsfw_enabled ? ' · Mature' : ''}
                        </p>
                      </div>
                    </div>
                  </div>

                  <p className="text-xs text-slate-400 truncate">
                    Created by <span className="text-slate-200 font-medium">{char.creator_username}</span>
                    <span aria-hidden="true"> · </span>
                    <span className="tabular-nums">
                      {new Date(char.created_at).toLocaleDateString()}
                    </span>
                    {char.guild_id
                      ? ` · ${discordGuilds.find((g) => g.id === char.guild_id)?.name ?? `Guild ${char.guild_id}`}`
                      : ' · Global'}
                    {char.discord_role_id ? ' · @Role ready' : ''}
                  </p>

                  <div className="flex flex-wrap gap-1">
                    {char.personality_traits.map((trait, idx) => (
                      <span
                        key={idx}
                        className="px-2 py-0.5 rounded bg-slate-800 text-[11px] text-slate-300"
                      >
                        {trait}
                      </span>
                    ))}
                  </div>

                  <div>
                    <p
                      className={`text-sm text-slate-300 leading-relaxed whitespace-pre-wrap ${
                        expandedBackstories.has(char.id) ? '' : 'line-clamp-4'
                      }`}
                    >
                      {char.backstory}
                    </p>
                    {char.backstory.length > 180 && (
                      <button
                        type="button"
                        onClick={() => toggleBackstory(char.id)}
                        className="mt-1 text-xs font-medium text-indigo-400 hover:text-indigo-300 transition-colors"
                      >
                        {expandedBackstories.has(char.id)
                          ? 'Show less'
                          : `Show full backstory (${char.backstory.length.toLocaleString()} chars)`}
                      </button>
                    )}
                  </div>
                </div>

                <div className="pt-3 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <button
                      type="button"
                      onClick={() => onChatWith(char)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-indigo-600/15 hover:bg-indigo-600/25 text-xs font-medium text-indigo-300 transition-colors whitespace-nowrap"
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                      Chat &amp; Memory
                    </button>
                    {!char.discord_role_id && onSyncRole && discordGuilds.length > 0 && (
                      <button
                        type="button"
                        disabled={syncingId === char.id}
                        onClick={async () => {
                          setSyncingId(char.id);
                          try {
                            await onSyncRole(char);
                          } finally {
                            setSyncingId(null);
                          }
                        }}
                        title="Create mentionable Discord @Role for this character"
                        className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap"
                      >
                        <AtSign className="w-3 h-3 text-indigo-400" />
                        {syncingId === char.id ? 'Syncing...' : '+ @Role'}
                      </button>
                    )}
                  </div>

                  {isConfirming ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmingDeleteId(null);
                          onDelete(char);
                        }}
                        className="px-2.5 py-1 rounded bg-red-600 hover:bg-red-500 text-xs font-medium text-white"
                      >
                        Confirm
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingDeleteId(null)}
                        className="px-2 py-1 rounded text-xs text-slate-400 hover:text-slate-200"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onInspect(char)}
                        aria-label={`Inspect ${char.name}`}
                        className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
                      >
                        <Eye className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onEdit(char)}
                        aria-label={`Edit ${char.name}`}
                        className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingDeleteId(char.id)}
                        aria-label={`Delete ${char.name}`}
                        className="p-2 rounded-lg text-slate-400 hover:text-red-400 hover:bg-slate-800 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
