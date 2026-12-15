import { useEffect, useRef, useState } from 'react';
import {
  Brain,
  CornerUpLeft,
  Layers,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import type {
  Character,
  FactCategory,
  MemoryMessage,
  MemorySnapshot,
} from '../core/types';
import { formatSpawnGreeting } from '../core/characterPrompt';
import { apiFetch } from '../lib/apiClient';
import { CharacterAvatar } from './CharacterAvatar';

interface SimulatorMessage {
  id: string;
  role: 'user' | 'assistant';
  author_id: string;
  author_name: string;
  character_id: string;
  content: string;
  reply_to_id: string | null;
  created_at: string;
  isGreeting?: boolean;
}

interface SimulatorMemoryViewProps {
  characters: Character[];
  selectedCharacterId: string | null;
  onSelectCharacter: (id: string) => void;
  recentSpawn?: { character: Character; greeting: string } | null;
  onEditCharacter: (char: Character) => void;
}

const SCOPE_KEY = 'sim:main-channel';

export function SimulatorMemoryView({
  characters,
  selectedCharacterId,
  onSelectCharacter,
  recentSpawn,
  onEditCharacter,
}: SimulatorMemoryViewProps) {
  const activeCharacter =
    characters.find((c) => c.id === selectedCharacterId) ?? characters[0] ?? null;

  const [messages, setMessages] = useState<SimulatorMessage[]>([]);
  const [replyTarget, setReplyTarget] = useState<{
    messageId: string;
    characterId: string;
    characterName: string;
    preview: string;
  } | null>(null);
  const [composerText, setComposerText] = useState('');
  const [speakerName, setSpeakerName] = useState('husSON');
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [lastUsage, setLastUsage] = useState<{
    model: string;
    latencyMs: number;
    totalTokens: number;
  } | null>(null);

  const [activeScope, setActiveScope] = useState<string>(SCOPE_KEY);
  const [availableScopes, setAvailableScopes] = useState<string[]>([SCOPE_KEY]);
  const [snapshot, setSnapshot] = useState<MemorySnapshot | null>(null);
  const [loadingMemory, setLoadingMemory] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [newFactText, setNewFactText] = useState('');
  const [newFactCategory, setNewFactCategory] = useState<FactCategory>('preference');

  const feedEndRef = useRef<HTMLDivElement | null>(null);

  // Load simulator channel messages for activeScope
  useEffect(() => {
    let cancelled = false;
    apiFetch(`/api/simulator/messages?scopeKey=${encodeURIComponent(activeScope)}`)
      .then((r) => r.json())
      .then((data) => {
        if (!cancelled && Array.isArray(data.messages)) {
          setMessages((prev) => {
            const existingGreetings = prev.filter((m) => m.isGreeting);
            const loaded = data.messages as SimulatorMessage[];
            const merged = [...loaded];
            for (const g of existingGreetings) {
              if (!merged.some((m) => m.id === g.id)) {
                merged.push(g);
              }
            }
            if (recentSpawn) {
              const greetingId = `spawn-${recentSpawn.character.id}`;
              if (!merged.some((m) => m.id === greetingId)) {
                merged.push({
                  id: greetingId,
                  role: 'assistant',
                  author_id: recentSpawn.character.id,
                  author_name: recentSpawn.character.name,
                  character_id: recentSpawn.character.id,
                  content: recentSpawn.greeting,
                  reply_to_id: null,
                  created_at: new Date().toISOString(),
                  isGreeting: true,
                });
              }
            }
            return merged;
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeScope, recentSpawn]);

  // Append spawn greeting when a brand new character is created
  useEffect(() => {
    if (!recentSpawn) return;
    setMessages((prev) => {
      const greetingId = `spawn-${recentSpawn.character.id}`;
      if (prev.some((m) => m.id === greetingId)) return prev;
      return [
        ...prev,
        {
          id: greetingId,
          role: 'assistant',
          author_id: recentSpawn.character.id,
          author_name: recentSpawn.character.name,
          character_id: recentSpawn.character.id,
          content: recentSpawn.greeting,
          reply_to_id: null,
          created_at: new Date().toISOString(),
          isGreeting: true,
        },
      ];
    });
  }, [recentSpawn]);

  // Load available scopes + bounded working memory snapshot for active character
  const refreshMemory = async (charId: string, scope = activeScope) => {
    setLoadingMemory(true);
    try {
      const scopesRes = await apiFetch(`/api/memory/${charId}/scopes`);
      let effectiveScope = scope;
      if (scopesRes.ok) {
        const sData = await scopesRes.json();
        if (Array.isArray(sData.scopes) && sData.scopes.length > 0) {
          setAvailableScopes(sData.scopes);
          if (!sData.scopes.includes(scope)) {
            effectiveScope = SCOPE_KEY;
            setActiveScope(SCOPE_KEY);
          }
        }
      }
      const snapRes = await apiFetch(
        `/api/memory/${charId}?scopeKey=${encodeURIComponent(effectiveScope)}`
      );
      if (snapRes.ok) {
        const data = (await snapRes.json()) as MemorySnapshot;
        setSnapshot(data);
      }
    } catch {
      // Non-fatal
    } finally {
      setLoadingMemory(false);
    }
  };

  useEffect(() => {
    setConfirmingClear(false);
    if (activeCharacter) {
      void refreshMemory(activeCharacter.id, activeScope);
    } else {
      setSnapshot(null);
    }
  }, [activeCharacter?.id, activeScope]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, sending]);

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = composerText.trim();
    if (!raw || sending || !activeCharacter) return;

    setChatError(null);
    setSending(true);

    // If user didn't click Reply and didn't type @Name, route to activeCharacter automatically
    const hasAtMention = characters.some((c) =>
      raw.toLowerCase().includes(`@${c.name.toLowerCase()}`)
    );
    const effectiveRepliedCharId = replyTarget
      ? replyTarget.characterId
      : hasAtMention
        ? null
        : activeCharacter.id;

    const optimisticId = `local-${Date.now()}`;
    const targetCharForOptimistic = replyTarget
      ? characters.find((c) => c.id === replyTarget.characterId) ?? activeCharacter
      : activeCharacter;

    setMessages((prev) => [
      ...prev,
      {
        id: optimisticId,
        role: 'user',
        author_id: 'dashboard-user',
        author_name: speakerName.trim() || 'husSON',
        character_id: targetCharForOptimistic.id,
        content: raw,
        reply_to_id: replyTarget?.messageId ?? null,
        created_at: new Date().toISOString(),
      },
    ]);
    setComposerText('');
    const currentReply = replyTarget;
    setReplyTarget(null);

    try {
      const res = await apiFetch('/api/simulator/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopeKey: activeScope,
          authorName: speakerName.trim() || 'husSON',
          content: raw,
          repliedCharacterId: effectiveRepliedCharId,
          activeChannelCharacterId: activeCharacter.id,
          replyToMessageId: currentReply?.messageId ?? null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to generate reply.');
      }

      const respondedChar: Character = data.matchedCharacter;
      onSelectCharacter(respondedChar.id);
      setSnapshot(data.snapshot);
      setLastUsage({
        model: data.model,
        latencyMs: data.latencyMs,
        totalTokens: data.usage?.total_tokens ?? 0,
      });

      setMessages((prev) => [
        ...prev,
        {
          id: `reply-${Date.now()}`,
          role: 'assistant',
          author_id: respondedChar.id,
          author_name: respondedChar.name,
          character_id: respondedChar.id,
          content: data.reply,
          reply_to_id: optimisticId,
          created_at: new Date().toISOString(),
        },
      ]);
    } catch (err) {
      setChatError((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const handleCompactMemory = async () => {
    if (!activeCharacter || compacting) return;
    setCompacting(true);
    try {
      const res = await apiFetch(`/api/memory/${activeCharacter.id}/consolidate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scopeKey: activeScope }),
      });
      if (res.ok) {
        setSnapshot(await res.json());
      }
    } finally {
      setCompacting(false);
    }
  };

  const handleAddFact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeCharacter || newFactText.trim().length < 6) return;
    const res = await apiFetch(`/api/memory/${activeCharacter.id}/facts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeKey: activeScope,
        fact_text: newFactText.trim(),
        category: newFactCategory,
        importance: 8,
      }),
    });
    if (res.ok) {
      setSnapshot(await res.json());
      setNewFactText('');
    }
  };

  const handleDeleteFact = async (factId: string) => {
    if (!activeCharacter) return;
    const res = await apiFetch(
      `/api/memory/${activeCharacter.id}/facts/${factId}?scopeKey=${encodeURIComponent(activeScope)}`,
      { method: 'DELETE' }
    );
    if (res.ok) {
      setSnapshot(await res.json());
    }
  };

  const handleClearMemory = async () => {
    if (!activeCharacter) return;
    const res = await apiFetch(
      `/api/memory/${activeCharacter.id}?scopeKey=${encodeURIComponent(activeScope)}`,
      { method: 'DELETE' }
    );
    if (res.ok) {
      setSnapshot(await res.json());
      setMessages((prev) => prev.filter((m) => m.character_id !== activeCharacter.id));
    }
  };

  const handleSummonToFeed = () => {
    if (!activeCharacter) return;
    const greeting = formatSpawnGreeting(
      activeCharacter,
      `@${speakerName.trim() || 'husSON'}`
    );
    setMessages((prev) => [
      ...prev,
      {
        id: `summon-${Date.now()}`,
        role: 'assistant',
        author_id: activeCharacter.id,
        author_name: activeCharacter.name,
        character_id: activeCharacter.id,
        content: greeting,
        reply_to_id: null,
        created_at: new Date().toISOString(),
        isGreeting: true,
      },
    ]);
  };

  if (!activeCharacter) {
    return (
      <div className="rounded-xl bg-slate-900 border border-slate-800 p-8 text-center">
        <p className="text-sm text-slate-300">
          Create a character first to test live Discord webhook chat and working memory.
        </p>
      </div>
    );
  }

  const budget = snapshot?.budget;

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
      {/* Left: Discord Webhook Channel Simulator */}
      <section
        aria-label="Discord Channel Simulator"
        className="xl:col-span-7 rounded-xl bg-slate-900 border border-slate-800 flex flex-col h-[700px] overflow-hidden"
      >
        {/* Channel Header */}
        <div className="px-5 py-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="text-slate-500 font-mono text-base">#</span>
            <h2 className="text-sm font-display font-semibold text-slate-100 truncate">
              character-lounge
            </h2>
            <span className="text-xs text-slate-500 hidden sm:inline">
              · Reply or @mention any character
            </span>
          </div>

          <div className="flex items-center gap-2">
            <label htmlFor="sim-speaker-input" className="sr-only">
              Your Discord Username
            </label>
            <input
              id="sim-speaker-input"
              type="text"
              value={speakerName}
              onChange={(e) => setSpeakerName(e.target.value)}
              placeholder="Username"
              className="w-28 px-2.5 py-1 rounded-md bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
            />
            <button
              type="button"
              onClick={handleSummonToFeed}
              className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap"
            >
              Summon {activeCharacter.name}
            </button>
          </div>
        </div>

        {/* Character Quick Mention Bar */}
        <div className="px-4 py-2 border-b border-slate-800/80 bg-slate-950/40 flex items-center gap-2 overflow-x-auto">
          <span className="text-xs text-slate-500 shrink-0">Active roster:</span>
          {characters.map((c) => {
            const isSelected = c.id === activeCharacter.id;
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => onSelectCharacter(c.id)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  isSelected
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-800/80 text-slate-300 hover:bg-slate-800'
                }`}
              >
                @{c.name}
              </button>
            );
          })}
        </div>

        {/* Message Feed */}
        <div
          className="flex-1 overflow-y-auto px-5 py-4 space-y-4"
          data-testid="simulator-feed"
        >
          {messages.length === 0 && (
            <div className="py-12 text-center space-y-2">
              <p className="text-sm text-slate-300">
                Channel is quiet. Mention{' '}
                <span className="font-mono text-indigo-300">@{activeCharacter.name}</span> or
                click <strong className="font-medium text-slate-200">Summon</strong> to start.
              </p>
              <p className="text-xs text-slate-500">
                Every message routes through the 3-tier Bounded Working Memory Engine and
                TokenHarbor DeepSeek-v4.1-flash:free.
              </p>
            </div>
          )}

          {messages.map((msg) => {
            const isAssistant = msg.role === 'assistant';
            const char = isAssistant
              ? characters.find((c) => c.id === msg.character_id) ?? activeCharacter
              : null;
            const repliedParent = msg.reply_to_id
              ? messages.find((m) => m.id === msg.reply_to_id)
              : null;

            return (
              <div key={msg.id} className="group space-y-1">
                {repliedParent && (
                  <div className="flex items-center gap-1.5 pl-11 text-xs text-slate-500 truncate">
                    <CornerUpLeft className="w-3 h-3 shrink-0" />
                    <span className="font-medium text-slate-400">
                      {repliedParent.author_name}
                    </span>
                    <span className="truncate">{repliedParent.content}</span>
                  </div>
                )}

                <div className="flex items-start gap-3">
                  {isAssistant && char ? (
                    <CharacterAvatar
                      name={char.name}
                      avatarUrl={char.avatar_url}
                      size="sm"
                    />
                  ) : (
                    <div
                      className="w-8 h-8 rounded-xl bg-indigo-950 border border-indigo-800/70 flex items-center justify-center text-xs font-semibold text-indigo-200 shrink-0"
                      aria-hidden="true"
                    >
                      {(msg.author_name[0] || 'U').toUpperCase()}
                    </div>
                  )}

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-sm font-medium text-slate-100 truncate">
                          {msg.author_name}
                        </span>
                        {isAssistant && (
                          <span className="px-1.5 py-0.5 rounded bg-indigo-600 text-[10px] font-semibold text-white leading-none">
                            APP
                          </span>
                        )}
                        <span className="text-[11px] text-slate-500 tabular-nums">
                          {new Date(msg.created_at).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </div>

                      {isAssistant && char && (
                        <div className="flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
                          <button
                            type="button"
                            onClick={() =>
                              setReplyTarget({
                                messageId: msg.id,
                                characterId: char.id,
                                characterName: char.name,
                                preview: msg.content,
                              })
                            }
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-xs text-slate-300"
                          >
                            <CornerUpLeft className="w-3 h-3" />
                            Reply
                          </button>
                        </div>
                      )}
                    </div>

                    <p className="text-sm text-slate-200 whitespace-pre-wrap leading-relaxed mt-0.5 break-words">
                      {msg.content}
                    </p>

                    {msg.isGreeting && char && (
                      <div className="mt-2">
                        <button
                          type="button"
                          onClick={() => onEditCharacter(char)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-200 transition-colors"
                        >
                          Continue setup
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

          {sending && (
            <div className="flex items-center gap-2.5 pl-11 text-xs text-slate-400">
              <span>
                <strong className="text-slate-200">
                  {replyTarget?.characterName || activeCharacter.name}
                </strong>{' '}
                is typing...
              </span>
            </div>
          )}
          <div ref={feedEndRef} />
        </div>

        {/* Composer */}
        <div className="p-4 border-t border-slate-800 bg-slate-950/60 space-y-2">
          {chatError && (
            <div
              role="alert"
              className="px-3 py-2 rounded-lg bg-red-950/60 border border-red-800/70 text-xs text-red-200"
            >
              {chatError}
            </div>
          )}

          {replyTarget && (
            <div className="flex items-center justify-between px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-300">
              <span className="truncate">
                Replying to <strong className="text-indigo-300">@{replyTarget.characterName}</strong>:{' '}
                {replyTarget.preview}
              </span>
              <button
                type="button"
                onClick={() => setReplyTarget(null)}
                aria-label="Cancel reply"
                className="p-1 text-slate-400 hover:text-slate-200"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <form onSubmit={handleSendMessage} className="flex items-center gap-2">
            <label htmlFor="sim-composer-input" className="sr-only">
              Message #character-lounge
            </label>
            <input
              id="sim-composer-input"
              type="text"
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              placeholder={
                replyTarget
                  ? `Reply to @${replyTarget.characterName}...`
                  : `Message @${activeCharacter.name} or mention any character...`
              }
              className="flex-1 px-3.5 py-2.5 rounded-lg bg-slate-900 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
            />
            <button
              type="submit"
              disabled={sending || !composerText.trim()}
              aria-label="Send message"
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-sm font-medium text-white transition-colors shrink-0"
            >
              <Send className="w-4 h-4" />
              Send
            </button>
          </form>

          {lastUsage && (
            <p className="text-[11px] text-slate-500 font-mono tabular-nums">
              Model: {lastUsage.model} · Latency: {lastUsage.latencyMs}ms · Completion usage:{' '}
              {lastUsage.totalTokens} tok
            </p>
          )}
        </div>
      </section>

      {/* Right: Bounded Working Memory Inspector */}
      <aside
        aria-label="Bounded Working Memory Inspector"
        className="xl:col-span-5 rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-5"
      >
        <div className="flex items-start justify-between gap-3 pb-4 border-b border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <Brain className="w-5 h-5 text-indigo-400 shrink-0" />
            <div className="min-w-0">
              <h2 className="text-base font-display font-semibold text-slate-100 truncate">
                Working Memory · {activeCharacter.name}
              </h2>
              <p className="text-xs text-slate-400">
                Anti-overflow 3-tier context budget
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleCompactMemory}
              disabled={compacting || loadingMemory}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-medium text-slate-200 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${compacting ? 'animate-spin' : ''}`} />
              Compact
            </button>
            {confirmingClear ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={async () => {
                    setConfirmingClear(false);
                    await handleClearMemory();
                  }}
                  className="px-2 py-1 rounded bg-red-600 hover:bg-red-500 text-xs font-medium text-white"
                >
                  Clear
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingClear(false)}
                  className="px-2 py-1 rounded text-xs text-slate-400 hover:text-slate-200"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingClear(true)}
                aria-label={`Clear memory for ${activeCharacter.name}`}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-red-950 text-slate-400 hover:text-red-300 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Scope Selector (Web Simulator + Discord Channels) */}
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="memory-scope-select" className="text-xs text-slate-400 shrink-0">
            Channel Scope
          </label>
          <select
            id="memory-scope-select"
            value={activeScope}
            onChange={(e) => setActiveScope(e.target.value)}
            className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
          >
            {availableScopes.map((scope) => (
              <option key={scope} value={scope}>
                {scope === 'sim:main-channel'
                  ? 'Web Simulator (#character-lounge)'
                  : `Discord ${scope}`}
              </option>
            ))}
          </select>
        </div>

        {/* Token Ceiling Meter */}
        {budget && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-300 font-medium">Prompt Input Ceiling</span>
              <span className="font-mono tabular-nums text-slate-200">
                {budget.totalTokens} / {budget.maxTotalTokens} tok ({budget.utilizationPct}%)
              </span>
            </div>
            <div className="h-2 rounded-full bg-slate-950 border border-slate-800 overflow-hidden">
              <div
                className={`h-full transition-all ${
                  budget.utilizationPct > 85 ? 'bg-amber-500' : 'bg-indigo-500'
                }`}
                style={{ width: `${Math.min(100, budget.utilizationPct)}%` }}
              />
            </div>

            <div className="grid grid-cols-2 gap-3 pt-1 text-xs">
              <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800">
                <div className="text-slate-500">Tier 1 Window</div>
                <div className="font-mono tabular-nums text-slate-100 mt-0.5">
                  {budget.activeWorkingMessages}/{budget.maxWorkingMessages} msgs ·{' '}
                  {budget.workingTokens}/{budget.maxWorkingTokens}t
                </div>
              </div>
              <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800">
                <div className="text-slate-500">Tier 2 + Tier 3</div>
                <div className="font-mono tabular-nums text-slate-100 mt-0.5">
                  {budget.summaryTokens}t sum · {budget.totalStoredFacts}/
                  {budget.maxStoredFacts} facts
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Tier 2 Rolling Summary */}
        <div className="space-y-2 pt-3 border-t border-slate-800">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5 text-slate-400" />
              Tier 2 · Rolling Episodic Summary
            </h3>
            <span className="text-[11px] font-mono tabular-nums text-slate-500">
              {snapshot?.state.summary_tokens ?? 0} / {budget?.maxSummaryTokens ?? 1800} tok
            </span>
          </div>
          <div className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 leading-relaxed min-h-[60px]">
            {snapshot?.state.rolling_summary
              ? snapshot.state.rolling_summary
              : `No archived turns yet. When Tier 1 exceeds ${budget?.maxWorkingMessages ?? 36} messages or ${(budget?.maxWorkingTokens ?? 9000).toLocaleString()} tokens, older turns compress here automatically.`}
          </div>
        </div>

        {/* Tier 1 Active Buffer Preview */}
        <div className="space-y-2 pt-3 border-t border-slate-800">
          <h3 className="text-xs font-semibold text-slate-300">
            Tier 1 · Active Sliding Window ({snapshot?.workingMessages.length ?? 0})
          </h3>
          <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
            {(snapshot?.workingMessages ?? []).length === 0 ? (
              <p className="text-xs text-slate-500">Working buffer is currently empty.</p>
            ) : (
              (snapshot?.workingMessages ?? []).map((m: MemoryMessage) => (
                <div
                  key={m.id}
                  className="px-2.5 py-1.5 rounded bg-slate-950 border border-slate-800/80 text-xs flex items-baseline justify-between gap-2"
                >
                  <span className="text-slate-300 truncate">
                    <strong className="text-slate-200">{m.author_name}:</strong> {m.content}
                  </span>
                  <span className="text-[10px] font-mono tabular-nums text-slate-500 shrink-0">
                    {m.token_count}t
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Tier 3 Extracted Long-Term Facts */}
        <div className="space-y-2.5 pt-3 border-t border-slate-800">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-300">
              Tier 3 · Long-Term Fact Store ({snapshot?.facts.length ?? 0}/
              {budget?.maxStoredFacts ?? 120})
            </h3>
          </div>

          <form onSubmit={handleAddFact} className="flex items-center gap-2">
            <select
              aria-label="Fact category"
              value={newFactCategory}
              onChange={(e) => setNewFactCategory(e.target.value as FactCategory)}
              className="px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
            >
              <option value="preference">Preference</option>
              <option value="user_trait">User Trait</option>
              <option value="relationship">Relationship</option>
              <option value="event">Event</option>
              <option value="lore">Lore</option>
            </select>
            <input
              type="text"
              aria-label="Pin memory fact"
              value={newFactText}
              onChange={(e) => setNewFactText(e.target.value)}
              placeholder="Pin a durable fact..."
              className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
            />
            <button
              type="submit"
              disabled={newFactText.trim().length < 6}
              aria-label="Add fact"
              className="p-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </form>

          <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1">
            {(snapshot?.facts ?? []).length === 0 ? (
              <p className="text-xs text-slate-500">
                Facts about users, promises, and lore are extracted automatically as you chat.
              </p>
            ) : (
              (snapshot?.facts ?? []).map((fact) => (
                <div
                  key={fact.id}
                  className="px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-800 flex items-start justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <p className="text-slate-200 break-words">{fact.fact_text}</p>
                    <p className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5">
                      {fact.category} · importance {fact.importance}/10 · used {fact.access_count}x
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeleteFact(fact.id)}
                    aria-label={`Delete fact ${fact.fact_text}`}
                    className="p-1 text-slate-500 hover:text-red-400 shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
