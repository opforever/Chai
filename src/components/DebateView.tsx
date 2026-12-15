import { useEffect, useRef, useState } from 'react';
import { Flame, Play, RotateCcw, Square, Swords } from 'lucide-react';
import type { Character, DebateTurn } from '../core/types';
import { apiFetch } from '../lib/apiClient';
import { CharacterAvatar } from './CharacterAvatar';
import type { DiscordGuildOption } from './CharacterWizardModal';

interface DiscordChannelOption {
  id: string;
  name: string;
  type: number;
}

interface DebateViewProps {
  characters: Character[];
  discordGuilds: DiscordGuildOption[];
  defaultGuildId: string | null;
}

const TOPIC_PRESETS = [
  'Is true loyalty worth more than absolute freedom?',
  'Should ancient mysteries be preserved or weaponized?',
  'Is midnight ramen superior to any fine-dining feast?',
  'Can machines ever truly understand human emotion?',
];

export function DebateView({
  characters,
  discordGuilds,
  defaultGuildId,
}: DebateViewProps) {
  const [characterAId, setCharacterAId] = useState<string>(characters[0]?.id ?? '');
  const [characterBId, setCharacterBId] = useState<string>(
    characters[1]?.id ?? characters[0]?.id ?? ''
  );
  const [topic, setTopic] = useState('');
  const [stanceA, setStanceA] = useState('');
  const [stanceB, setStanceB] = useState('');
  const [rounds, setRounds] = useState(2);

  const [discordChannels, setDiscordChannels] = useState<DiscordChannelOption[]>([]);
  const [targetChannelId, setTargetChannelId] = useState<string>('');

  const [turns, setTurns] = useState<DebateTurn[]>([]);
  const [running, setRunning] = useState(false);
  const [activeStatus, setActiveStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [completedMeta, setCompletedMeta] = useState<{
    totalLatencyMs: number;
    totalTokens: number;
  } | null>(null);

  const stopRequestedRef = useRef(false);
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (characters.length > 0 && !characters.some((c) => c.id === characterAId)) {
      setCharacterAId(characters[0].id);
    }
    if (characters.length > 1 && (!characterBId || characterBId === characterAId)) {
      const other = characters.find((c) => c.id !== (characterAId || characters[0]?.id));
      if (other) setCharacterBId(other.id);
    }
  }, [characters, characterAId, characterBId]);

  useEffect(() => {
    const guildId = defaultGuildId || discordGuilds[0]?.id;
    if (!guildId) return;
    apiFetch(`/api/discord/channels?guildId=${encodeURIComponent(guildId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.channels)) {
          setDiscordChannels(data.channels as DiscordChannelOption[]);
        }
      })
      .catch(() => {});
  }, [defaultGuildId, discordGuilds]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns.length, activeStatus]);

  const charA = characters.find((c) => c.id === characterAId) ?? null;
  const charB = characters.find((c) => c.id === characterBId) ?? null;

  const handleSwap = () => {
    if (running) return;
    setCharacterAId(characterBId);
    setCharacterBId(characterAId);
    setStanceA(stanceB);
    setStanceB(stanceA);
  };

  const handleStop = () => {
    stopRequestedRef.current = true;
    setActiveStatus('Stopping after current turn...');
  };

  const handleReset = () => {
    if (running) return;
    setTurns([]);
    setError(null);
    setCompletedMeta(null);
    setActiveStatus(null);
  };

  const handleStartDebate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (running) return;
    const cleanTopic = topic.trim();
    if (!charA || !charB) {
      setError('Create at least two characters to start a debate.');
      return;
    }
    if (charA.id === charB.id) {
      setError('Pick two different characters to debate each other.');
      return;
    }
    if (cleanTopic.length < 3) {
      setError('Enter a debate topic (at least 3 characters).');
      return;
    }

    stopRequestedRef.current = false;
    setRunning(true);
    setError(null);
    setTurns([]);
    setCompletedMeta(null);

    const collected: DebateTurn[] = [];
    const startedAt = Date.now();
    let totalTokens = 0;

    try {
      for (let round = 1; round <= rounds; round++) {
        for (const speaker of ['A', 'B'] as const) {
          if (stopRequestedRef.current) break;

          const activeChar = speaker === 'A' ? charA : charB;
          setActiveStatus(
            `Round ${round}/${rounds}: ${activeChar.name} is formulating an argument...`
          );

          const res = await apiFetch('/api/debate/turn', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              characterAId: charA.id,
              characterBId: charB.id,
              topic: cleanTopic,
              round,
              totalRounds: rounds,
              speaker,
              transcript: collected,
              stanceA: stanceA.trim() || undefined,
              stanceB: stanceB.trim() || undefined,
              discordChannelId: targetChannelId || undefined,
              announceOpener: round === 1 && speaker === 'A',
            }),
          });

          const data = await res.json();
          if (!res.ok) {
            throw new Error(data.error || 'Failed to generate debate turn.');
          }

          const turn = data.turn as DebateTurn;
          collected.push(turn);
          totalTokens += turn.total_tokens || 0;
          setTurns([...collected]);
        }
        if (stopRequestedRef.current) break;
      }

      const totalLatencyMs = Date.now() - startedAt;
      if (collected.length > 0) {
        await apiFetch('/api/debate/finalize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            characterAId: charA.id,
            characterBId: charB.id,
            topic: cleanTopic,
            turns: collected,
            totalLatencyMs,
            discordChannelId: targetChannelId || undefined,
          }),
        });
      }

      setCompletedMeta({ totalLatencyMs, totalTokens });
      setActiveStatus(null);
    } catch (err) {
      setError((err as Error).message);
      setActiveStatus(null);
    } finally {
      setRunning(false);
    }
  };

  if (characters.length < 2) {
    return (
      <div className="rounded-xl bg-slate-900 border border-slate-800 p-8 text-center space-y-2">
        <Swords className="w-8 h-8 text-indigo-400 mx-auto" />
        <h2 className="text-base font-display font-semibold text-slate-100">
          Need at least 2 characters
        </h2>
        <p className="text-sm text-slate-400">
          Create or seed at least two AI characters to launch a character-vs-character debate.
        </p>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
      {/* Left: Debate Matchup Setup */}
      <form
        onSubmit={handleStartDebate}
        className="xl:col-span-5 rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-4"
      >
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <Swords className="w-4 h-4 text-indigo-400" />
            <h2 className="text-base font-display font-semibold text-slate-100">
              Debate Matchup
            </h2>
          </div>
          <button
            type="button"
            onClick={handleSwap}
            disabled={running}
            className="text-xs text-indigo-300 hover:text-indigo-200 disabled:opacity-40"
          >
            Swap sides
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor="debate-char-a"
              className="block text-xs font-medium text-slate-300 mb-1.5"
            >
              Debater 1 (Opening)
            </label>
            <select
              id="debate-char-a"
              value={characterAId}
              onChange={(e) => setCharacterAId(e.target.value)}
              disabled={running}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
            >
              {characters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="debate-char-b"
              className="block text-xs font-medium text-slate-300 mb-1.5"
            >
              Debater 2 (Counter)
            </label>
            <select
              id="debate-char-b"
              value={characterBId}
              onChange={(e) => setCharacterBId(e.target.value)}
              disabled={running}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
            >
              {characters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label
            htmlFor="debate-topic-input"
            className="block text-xs font-medium text-slate-300 mb-1.5"
          >
            Debate Topic
          </label>
          <textarea
            id="debate-topic-input"
            rows={2}
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            disabled={running}
            placeholder="e.g., Does absolute power inevitably corrupt even the noblest hero?"
            className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 resize-none"
          />
          <div className="flex flex-wrap gap-1.5 mt-2">
            {TOPIC_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                disabled={running}
                onClick={() => setTopic(preset)}
                className="px-2 py-1 rounded bg-slate-800/80 hover:bg-slate-800 text-[11px] text-slate-300 text-left transition-colors"
              >
                {preset}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor="debate-stance-a"
              className="block text-xs font-medium text-slate-400 mb-1"
            >
              {charA?.name || 'Debater 1'} Angle (optional)
            </label>
            <input
              id="debate-stance-a"
              type="text"
              value={stanceA}
              onChange={(e) => setStanceA(e.target.value)}
              disabled={running}
              placeholder="e.g., Argue in favor"
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label
              htmlFor="debate-stance-b"
              className="block text-xs font-medium text-slate-400 mb-1"
            >
              {charB?.name || 'Debater 2'} Angle (optional)
            </label>
            <input
              id="debate-stance-b"
              type="text"
              value={stanceB}
              onChange={(e) => setStanceB(e.target.value)}
              disabled={running}
              placeholder="e.g., Argue against"
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor="debate-rounds-select"
              className="block text-xs font-medium text-slate-300 mb-1.5"
            >
              Rounds (1–5)
            </label>
            <select
              id="debate-rounds-select"
              value={rounds}
              onChange={(e) => setRounds(Number(e.target.value))}
              disabled={running}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
            >
              {[1, 2, 3, 4, 5].map((r) => (
                <option key={r} value={r}>
                  {r} {r === 1 ? 'round' : 'rounds'} ({r * 2} turns)
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="debate-discord-channel"
              className="block text-xs font-medium text-slate-300 mb-1.5"
            >
              Broadcast Target
            </label>
            <select
              id="debate-discord-channel"
              value={targetChannelId}
              onChange={(e) => setTargetChannelId(e.target.value)}
              disabled={running}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
            >
              <option value="">Web Studio Only</option>
              {discordChannels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  Discord #{ch.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="px-3.5 py-2.5 rounded-lg bg-red-950/60 border border-red-800/70 text-xs text-red-200"
          >
            {error}
          </div>
        )}

        <div className="flex items-center gap-2 pt-1">
          {running ? (
            <button
              type="button"
              onClick={handleStop}
              className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-medium text-white transition-colors"
            >
              <Square className="w-4 h-4" />
              Stop Debate
            </button>
          ) : (
            <button
              type="submit"
              disabled={!topic.trim() || characterAId === characterBId}
              className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-sm font-medium text-white transition-colors"
            >
              <Play className="w-4 h-4" />
              Start Debate
            </button>
          )}
          <button
            type="button"
            onClick={handleReset}
            disabled={running || turns.length === 0}
            aria-label="Reset debate transcript"
            className="p-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-300 transition-colors"
          >
            <RotateCcw className="w-4 h-4" />
          </button>
        </div>

        <p className="text-[11px] text-slate-500 leading-relaxed">
          You can also launch a live debate directly in any Discord channel with{' '}
          <code className="text-slate-300">/debate</code>.
        </p>
      </form>

      {/* Right: Live Debate Transcript */}
      <section
        aria-label="Live Debate Stage"
        className="xl:col-span-7 rounded-xl bg-slate-900 border border-slate-800 flex flex-col h-[700px] overflow-hidden"
      >
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Flame className="w-4 h-4 text-amber-400 shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-display font-semibold text-slate-100 truncate">
                {charA && charB ? `${charA.name} vs ${charB.name}` : 'Debate Stage'}
              </h2>
              {topic.trim() && (
                <p className="text-xs text-slate-400 truncate">Topic: {topic.trim()}</p>
              )}
            </div>
          </div>

          {completedMeta && (
            <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
              {turns.length} turns · {completedMeta.totalLatencyMs}ms ·{' '}
              {completedMeta.totalTokens} tok
            </span>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {turns.length === 0 && !running && (
            <div className="py-16 text-center space-y-2 max-w-md mx-auto">
              <p className="text-sm text-slate-300">
                Choose two characters and a topic, then click{' '}
                <strong className="font-medium text-slate-100">Start Debate</strong>.
              </p>
              <p className="text-xs text-slate-500">
                Each character stays in persona, draws from their bounded working memory, and
                rebuts the other turn by turn.
              </p>
            </div>
          )}

          {turns.map((turn, idx) => {
            const isA = turn.speaker === 'A';
            return (
              <article
                key={`${turn.round}-${turn.speaker}-${idx}`}
                className={`rounded-xl border p-4 space-y-2 ${
                  isA
                    ? 'bg-slate-950/90 border-indigo-900/60'
                    : 'bg-slate-950/60 border-slate-800'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <CharacterAvatar
                      name={turn.character_name}
                      avatarUrl={turn.avatar_url}
                      size="sm"
                    />
                    <span className="text-sm font-semibold text-slate-100 truncate">
                      {turn.character_name}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-mono font-medium ${
                        isA
                          ? 'bg-indigo-600/20 text-indigo-300'
                          : 'bg-amber-600/20 text-amber-300'
                      }`}
                    >
                      Round {turn.round}/{rounds} · {isA ? 'Side A' : 'Side B'}
                    </span>
                  </div>

                  <span className="text-[11px] font-mono tabular-nums text-slate-500 shrink-0">
                    {turn.latency_ms}ms
                  </span>
                </div>

                <p className="text-sm text-slate-200 whitespace-pre-wrap leading-relaxed">
                  {turn.content}
                </p>
              </article>
            );
          })}

          {activeStatus && (
            <div className="px-4 py-3 rounded-lg bg-slate-950 border border-slate-800 text-xs text-indigo-300 font-mono">
              {activeStatus}
            </div>
          )}
          <div ref={feedEndRef} />
        </div>
      </section>
    </div>
  );
}
