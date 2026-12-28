import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Hash,
  RefreshCw,
  Send,
  Sparkles,
  UserCog,
} from 'lucide-react';
import type { AppSettings, Character } from '../core/types';
import { apiFetch } from '../lib/apiClient';
import { CharacterAvatar } from './CharacterAvatar';
import type { DiscordGuildOption } from './CharacterWizardModal';

interface DiscordChannelOption {
  id: string;
  name: string;
  type: number;
}

interface SentRecord {
  id: string;
  messageId: string;
  channelId: string;
  channelName: string;
  username: string;
  avatarUrl: string | null;
  content: string;
  muteReplies: boolean;
  linkedCharacterName: string | null;
  sentAt: string;
}

interface DiscordSenderViewProps {
  characters: Character[];
  discordGuilds: DiscordGuildOption[];
  defaultGuildId: string | null;
  settings: AppSettings | null;
}

type IdentityMode = 'character' | 'custom';

function sanitizePreviewAvatar(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/src/assets/images/')) return trimmed;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(trimmed)) return trimmed;
  return null;
}

export function DiscordSenderView({
  characters,
  discordGuilds,
  defaultGuildId,
  settings,
}: DiscordSenderViewProps) {
  const initialGuild =
    settings?.defaultGuildId || defaultGuildId || discordGuilds[0]?.id || '';

  const [guildId, setGuildId] = useState<string>(initialGuild);
  const [channels, setChannels] = useState<DiscordChannelOption[]>([]);
  const [channelsLoading, setChannelsLoading] = useState(false);
  const [channelId, setChannelId] = useState<string>('');

  const [mode, setMode] = useState<IdentityMode>(
    characters.length > 0 ? 'character' : 'custom'
  );
  const [selectedCharacterId, setSelectedCharacterId] = useState<string>(
    characters[0]?.id ?? ''
  );
  const [characterDisplayName, setCharacterDisplayName] = useState<string>('');
  const [characterAvatarOverride, setCharacterAvatarOverride] = useState<string>('');
  const [muteReplies, setMuteReplies] = useState<boolean>(true);

  const [customName, setCustomName] = useState<string>('');
  const [customAvatarUrl, setCustomAvatarUrl] = useState<string>('');

  const [content, setContent] = useState<string>('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successInfo, setSuccessInfo] = useState<{
    messageId: string;
    channelName: string;
    username: string;
  } | null>(null);
  const [history, setHistory] = useState<SentRecord[]>([]);

  useEffect(() => {
    if (!guildId && initialGuild) {
      setGuildId(initialGuild);
    }
  }, [guildId, initialGuild]);

  useEffect(() => {
    if (characters.length > 0 && !characters.some((c) => c.id === selectedCharacterId)) {
      setSelectedCharacterId(characters[0].id);
    }
  }, [characters, selectedCharacterId]);

  const loadChannels = useCallback(
    async (targetGuild: string) => {
      if (!targetGuild) {
        setChannels([]);
        setChannelId('');
        return;
      }
      setChannelsLoading(true);
      try {
        const res = await apiFetch(
          `/api/discord/channels?guildId=${encodeURIComponent(targetGuild)}`
        );
        if (!res.ok) return;
        const data = (await res.json()) as { channels?: DiscordChannelOption[] };
        const list = Array.isArray(data.channels) ? data.channels : [];
        setChannels(list);
        setChannelId((prev) => {
          if (prev && list.some((c) => c.id === prev)) return prev;
          const preferred = settings?.discordTestChannelId;
          if (preferred && list.some((c) => c.id === preferred)) return preferred;
          return list[0]?.id ?? '';
        });
      } finally {
        setChannelsLoading(false);
      }
    },
    [settings?.discordTestChannelId]
  );

  useEffect(() => {
    void loadChannels(guildId);
  }, [guildId, loadChannels]);

  const selectedCharacter = useMemo(
    () => characters.find((c) => c.id === selectedCharacterId) ?? null,
    [characters, selectedCharacterId]
  );

  const selectedChannel = useMemo(
    () => channels.find((c) => c.id === channelId) ?? null,
    [channels, channelId]
  );

  const effectivePreviewName =
    mode === 'character'
      ? characterDisplayName.trim() || selectedCharacter?.name || 'Character'
      : customName.trim() || 'Custom Bot';

  const effectivePreviewAvatar = useMemo(() => {
    if (mode === 'character') {
      const override = characterAvatarOverride.trim();
      if (override) return sanitizePreviewAvatar(override);
      return sanitizePreviewAvatar(selectedCharacter?.avatar_url);
    }
    return sanitizePreviewAvatar(customAvatarUrl);
  }, [mode, characterAvatarOverride, selectedCharacter, customAvatarUrl]);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (sending) return;

    setError(null);
    setSuccessInfo(null);

    if (!channelId) {
      setError('Select a Discord channel first.');
      return;
    }
    if (!content.trim()) {
      setError('Type a message to send.');
      return;
    }
    if (content.length > 2000) {
      setError('Discord messages cannot exceed 2,000 characters.');
      return;
    }

    if (mode === 'character' && !selectedCharacter) {
      setError('Select a character or switch to Custom Name & Avatar.');
      return;
    }
    if (mode === 'custom' && !customName.trim()) {
      setError('Enter a bot display name.');
      return;
    }

    setSending(true);
    try {
      const payload =
        mode === 'character' && selectedCharacter
          ? {
              guildId: guildId || undefined,
              channelId,
              characterId: selectedCharacter.id,
              username: characterDisplayName.trim() || selectedCharacter.name,
              avatarUrl: characterAvatarOverride.trim() || undefined,
              useCharacterAvatar: true,
              muteReplies,
              content,
            }
          : {
              guildId: guildId || undefined,
              channelId,
              username: customName.trim(),
              avatarUrl: customAvatarUrl.trim() || undefined,
              muteReplies,
              content,
            };

      const res = await apiFetch('/api/discord/send-message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        messageId?: string;
        username?: string;
        muteReplies?: boolean;
        error?: string;
      };

      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Could not send message to Discord.');
      }

      const channelName = selectedChannel?.name || channelId;
      const sentName = data.username || effectivePreviewName;
      const wasMuted = typeof data.muteReplies === 'boolean' ? data.muteReplies : muteReplies;
      setSuccessInfo({
        messageId: data.messageId || '',
        channelName,
        username: sentName,
      });

      setHistory((prev) => [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          messageId: data.messageId || '',
          channelId,
          channelName,
          username: sentName,
          avatarUrl: effectivePreviewAvatar,
          content,
          muteReplies: wasMuted,
          linkedCharacterName:
            mode === 'character' && !wasMuted && selectedCharacter
              ? selectedCharacter.name
              : null,
          sentAt: new Date().toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          }),
        },
        ...prev.slice(0, 14),
      ]);
      setContent('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-xl font-display font-semibold text-slate-100">
            Send as Bot / Character
          </h2>
          <p className="text-sm text-slate-400 mt-0.5">
            Post directly into any Discord text channel using a saved character or any custom display name and avatar.
          </p>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="px-4 py-3 rounded-lg bg-red-950/60 border border-red-800/70 text-sm text-red-200"
        >
          {error}
        </div>
      )}

      {successInfo && (
        <div className="px-4 py-3 rounded-lg bg-emerald-950/50 border border-emerald-800/70 text-sm text-emerald-200 flex items-center gap-2.5">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>
            Sent to <span className="font-semibold">#{successInfo.channelName}</span> as{' '}
            <span className="font-semibold">{successInfo.username}</span>
            {successInfo.messageId ? (
              <span className="text-emerald-300/70 font-mono text-xs ml-2">
                (ID {successInfo.messageId})
              </span>
            ) : null}
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Composer Form */}
        <form
          onSubmit={handleSend}
          className="lg:col-span-7 bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-5"
        >
          {/* Server & Channel Selection */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Discord Server
              </label>
              <select
                value={guildId}
                onChange={(e) => setGuildId(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              >
                {discordGuilds.length === 0 ? (
                  <option value="">No Discord servers found</option>
                ) : (
                  discordGuilds.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))
                )}
              </select>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-medium text-slate-300">
                  Target Channel
                </label>
                <button
                  type="button"
                  onClick={() => void loadChannels(guildId)}
                  disabled={channelsLoading || !guildId}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 disabled:opacity-50"
                >
                  <RefreshCw
                    className={`w-3 h-3 ${channelsLoading ? 'animate-spin' : ''}`}
                  />
                  Refresh
                </button>
              </div>
              <select
                value={channelId}
                onChange={(e) => setChannelId(e.target.value)}
                disabled={channelsLoading || channels.length === 0}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500 disabled:opacity-60"
              >
                {channels.length === 0 ? (
                  <option value="">
                    {channelsLoading ? 'Loading channels...' : 'No text channels available'}
                  </option>
                ) : (
                  channels.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      # {ch.name}
                    </option>
                  ))
                )}
              </select>
            </div>
          </div>

          {/* Identity Mode Switcher */}
          <div>
            <span className="block text-xs font-medium text-slate-300 mb-2">
              Sender Identity
            </span>
            <div className="grid grid-cols-2 gap-2 p-1 rounded-lg bg-slate-950 border border-slate-800">
              <button
                type="button"
                onClick={() => setMode('character')}
                className={`inline-flex items-center justify-center gap-2 px-3 py-2 rounded-md text-xs font-medium transition-colors ${
                  mode === 'character'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5" />
                Saved Character
              </button>
              <button
                type="button"
                onClick={() => setMode('custom')}
                className={`inline-flex items-center justify-center gap-2 px-3 py-2 rounded-md text-xs font-medium transition-colors ${
                  mode === 'custom'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <UserCog className="w-3.5 h-3.5" />
                Custom Name & Avatar
              </button>
            </div>
          </div>

          {mode === 'character' ? (
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Choose Character
                </label>
                <select
                  value={selectedCharacterId}
                  onChange={(e) => {
                    setSelectedCharacterId(e.target.value);
                    setCharacterDisplayName('');
                    setCharacterAvatarOverride('');
                  }}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
                >
                  {characters.length === 0 ? (
                    <option value="">No saved characters yet</option>
                  ) : (
                    characters.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Display Name Override{' '}
                    <span className="text-slate-500 font-normal">(optional)</span>
                  </label>
                  <input
                    type="text"
                    maxLength={80}
                    value={characterDisplayName}
                    onChange={(e) => setCharacterDisplayName(e.target.value)}
                    placeholder={selectedCharacter?.name || 'Character name'}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Avatar URL Override{' '}
                    <span className="text-slate-500 font-normal">(optional https://)</span>
                  </label>
                  <input
                    type="url"
                    maxLength={1024}
                    value={characterAvatarOverride}
                    onChange={(e) => setCharacterAvatarOverride(e.target.value)}
                    placeholder="Leave blank to use saved portrait"
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Bot Display Name <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  maxLength={80}
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder="e.g. System Announcer"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Avatar Image URL{' '}
                  <span className="text-slate-500 font-normal">(https:// link)</span>
                </label>
                <input
                  type="url"
                  maxLength={1024}
                  value={customAvatarUrl}
                  onChange={(e) => setCustomAvatarUrl(e.target.value)}
                  placeholder="https://example.com/avatar.png"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>
          )}

          {/* Message Content */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-medium text-slate-300">
                Message
              </label>
              <span
                className={`text-[11px] font-mono ${
                  content.length > 1900 ? 'text-amber-400' : 'text-slate-500'
                }`}
              >
                {content.length} / 2,000
              </span>
            </div>
            <textarea
              rows={5}
              maxLength={2000}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  void handleSend(e);
                }
              }}
              placeholder="Write the message to post in Discord... (Ctrl/Cmd + Enter to send)"
              className="w-full px-3.5 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-indigo-500 resize-y"
            />
          </div>

          {/* Reply Blocking Toggle (ON by default) */}
          <div className="flex items-center justify-between gap-4 p-3.5 rounded-lg bg-slate-950 border border-slate-800">
            <div className="space-y-0.5">
              <div className="text-xs font-medium text-slate-200">
                Don&apos;t send replies to AI
              </div>
              <p className="text-[11px] text-slate-400">
                {muteReplies
                  ? 'On: users replying to this message in Discord will not trigger an AI reply.'
                  : mode === 'character' && selectedCharacter
                    ? `Off: users replying to this message will trigger ${selectedCharacter.name} AI to respond.`
                    : 'Off: replies matching a character name may trigger an AI response.'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={muteReplies}
              aria-label="Don't send replies to AI"
              onClick={() => setMuteReplies((v) => !v)}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
                muteReplies
                  ? 'bg-indigo-600 border-indigo-500'
                  : 'bg-slate-800 border-slate-700'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  muteReplies ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-xs text-slate-500">
              Supports Discord markdown &amp; user/role mentions.
            </span>
            <button
              type="submit"
              disabled={sending || !channelId || !content.trim()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium text-white transition-colors"
            >
              <Send className="w-4 h-4" />
              {sending ? 'Sending...' : 'Send to Discord'}
            </button>
          </div>
        </form>

        {/* Live Discord Preview & Recent History */}
        <div className="lg:col-span-5 space-y-6">
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
                Discord Preview
              </span>
              {selectedChannel && (
                <span className="inline-flex items-center gap-1 text-xs text-slate-400 font-mono">
                  <Hash className="w-3 h-3" />
                  {selectedChannel.name}
                </span>
              )}
            </div>

            <div className="rounded-lg bg-[#313338] border border-slate-800 p-4 flex items-start gap-3">
              <div className="shrink-0">
                {effectivePreviewAvatar ? (
                  <img
                    src={effectivePreviewAvatar}
                    alt={`${effectivePreviewName} preview`}
                    referrerPolicy="no-referrer"
                    className="w-10 h-10 rounded-full object-cover bg-slate-700"
                  />
                ) : (
                  <CharacterAvatar
                    name={effectivePreviewName}
                    avatarUrl={null}
                    size="md"
                  />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-sm font-semibold text-white truncate">
                    {effectivePreviewName}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-[#5865F2] text-[10px] font-semibold uppercase tracking-wide text-white leading-none">
                    APP
                  </span>
                  <span className="text-[11px] text-slate-400 ml-0.5">
                    Today at {new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                <p className="mt-1 text-sm text-slate-200 whitespace-pre-wrap break-words">
                  {content.trim() || 'Your message preview will appear here...'}
                </p>
              </div>
            </div>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-medium uppercase tracking-wider text-slate-400">
                Sent This Session
              </h3>
              <span className="text-xs text-slate-500">{history.length}</span>
            </div>

            {history.length === 0 ? (
              <p className="text-xs text-slate-500 py-4 text-center">
                Messages you send from this page will appear here for quick reuse.
              </p>
            ) : (
              <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
                {history.map((item) => (
                  <div
                    key={item.id}
                    className="p-3 rounded-lg bg-slate-950 border border-slate-800/80 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-slate-200 truncate">
                        {item.username}{' '}
                        <span className="text-slate-500 font-normal">
                          in #{item.channelName}
                        </span>
                      </span>
                      <span className="text-[11px] text-slate-500 shrink-0">
                        {item.sentAt}
                      </span>
                    </div>
                    <p className="text-xs text-slate-300 line-clamp-3 whitespace-pre-wrap break-words">
                      {item.content}
                    </p>
                    <div className="flex items-center justify-between pt-1">
                      <span className="text-[11px] text-slate-500 font-mono">
                        {item.muteReplies
                          ? 'AI replies muted'
                          : item.linkedCharacterName
                            ? `Reply-linked: ${item.linkedCharacterName}`
                            : 'One-off webhook'}
                      </span>
                      <button
                        type="button"
                        onClick={() => setContent(item.content)}
                        className="text-[11px] text-indigo-400 hover:text-indigo-300 font-medium"
                      >
                        Load into box
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
