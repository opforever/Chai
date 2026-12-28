import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowDown,
  AtSign,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Hash,
  PanelLeft,
  Quote,
  RefreshCw,
  Send,
  SlidersHorizontal,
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

interface ChannelMessageItem {
  id: string;
  content: string;
  timestamp: string;
  authorId: string;
  authorName: string;
  authorUsername: string;
  authorAvatarUrl: string | null;
  isBot: boolean;
  isWebhook: boolean;
  replyTo: {
    id: string;
    authorName: string;
    content: string;
  } | null;
  attachments: Array<{
    id: string;
    filename: string;
    url: string;
    isImage: boolean;
  }>;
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

function formatDiscordTimestamp(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const now = new Date();
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  const timeStr = dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (sameDay) return `Today at ${timeStr}`;
  return `${dt.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${timeStr}`;
}

function formatShortTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function shouldGroupWithPrevious(
  prev: ChannelMessageItem | undefined,
  curr: ChannelMessageItem
): boolean {
  if (!prev || curr.replyTo) return false;
  if (prev.authorName !== curr.authorName || prev.isBot !== curr.isBot) return false;
  if (prev.authorAvatarUrl !== curr.authorAvatarUrl) return false;
  const tPrev = Date.parse(prev.timestamp);
  const tCurr = Date.parse(curr.timestamp);
  if (!Number.isFinite(tPrev) || !Number.isFinite(tCurr)) return false;
  return tCurr - tPrev >= 0 && tCurr - tPrev <= 5 * 60 * 1000;
}

function mergeMessagesChronological(
  existing: ChannelMessageItem[],
  incoming: ChannelMessageItem[]
): ChannelMessageItem[] {
  const map = new Map<string, ChannelMessageItem>();
  for (const m of existing) map.set(m.id, m);
  for (const m of incoming) map.set(m.id, m);
  return Array.from(map.values()).sort((a, b) => {
    if (a.id.length !== b.id.length) return a.id.length - b.id.length;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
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
  const [mobileChannelsOpen, setMobileChannelsOpen] = useState(false);

  const [mode, setMode] = useState<IdentityMode>(
    characters.length > 0 ? 'character' : 'custom'
  );
  const [selectedCharacterId, setSelectedCharacterId] = useState<string>(
    characters[0]?.id ?? ''
  );
  const [characterDisplayName, setCharacterDisplayName] = useState<string>('');
  const [characterAvatarOverride, setCharacterAvatarOverride] = useState<string>('');
  const [muteReplies, setMuteReplies] = useState<boolean>(true);
  const [identityExpanded, setIdentityExpanded] = useState<boolean>(true);

  const [customName, setCustomName] = useState<string>('');
  const [customAvatarUrl, setCustomAvatarUrl] = useState<string>('');

  const [content, setContent] = useState<string>('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentNotice, setSentNotice] = useState<string | null>(null);

  const [channelMessages, setChannelMessages] = useState<ChannelMessageItem[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [livePolling, setLivePolling] = useState(false);

  const feedContainerRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingPrependScrollRef = useRef<{
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);
  const shouldScrollBottomRef = useRef(false);
  const activeChannelRef = useRef(channelId);
  activeChannelRef.current = channelId;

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

  useEffect(() => {
    if (!sentNotice) return;
    const t = setTimeout(() => setSentNotice(null), 3500);
    return () => clearTimeout(t);
  }, [sentNotice]);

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

  const loadLatestMessages = useCallback(
    async (
      targetChannelId: string,
      opts?: { preserveHistory?: boolean; scrollBottom?: boolean }
    ) => {
      if (!targetChannelId) {
        setChannelMessages([]);
        setHasMoreOlder(false);
        return;
      }
      if (!opts?.preserveHistory) {
        setMessagesLoading(true);
      }
      setMessagesError(null);
      try {
        const res = await apiFetch(
          `/api/discord/channels/${encodeURIComponent(targetChannelId)}/messages?limit=100`
        );
        const data = (await res.json()) as {
          ok?: boolean;
          messages?: ChannelMessageItem[];
          hasMore?: boolean;
          error?: string;
        };
        if (activeChannelRef.current !== targetChannelId) return;
        if (!res.ok || !data.ok) {
          throw new Error(data.error || 'Failed to load channel messages.');
        }
        const fetched = Array.isArray(data.messages) ? data.messages : [];
        if (opts?.scrollBottom) {
          shouldScrollBottomRef.current = true;
        }
        if (opts?.preserveHistory) {
          setChannelMessages((prev) => mergeMessagesChronological(prev, fetched));
        } else {
          setChannelMessages(fetched);
          setHasMoreOlder(Boolean(data.hasMore));
        }
      } catch (err) {
        if (activeChannelRef.current === targetChannelId) {
          setMessagesError((err as Error).message);
        }
      } finally {
        if (!opts?.preserveHistory && activeChannelRef.current === targetChannelId) {
          setMessagesLoading(false);
        }
      }
    },
    []
  );

  const loadOlderMessages = useCallback(async () => {
    if (!channelId || loadingOlder || !hasMoreOlder || channelMessages.length === 0) {
      return;
    }
    const oldestId = channelMessages[0]?.id;
    if (!oldestId) return;

    const container = feedContainerRef.current;
    if (container) {
      pendingPrependScrollRef.current = {
        prevScrollHeight: container.scrollHeight,
        prevScrollTop: container.scrollTop,
      };
    }

    setLoadingOlder(true);
    setMessagesError(null);
    const targetChannelId = channelId;
    try {
      const res = await apiFetch(
        `/api/discord/channels/${encodeURIComponent(targetChannelId)}/messages?limit=100&before=${encodeURIComponent(oldestId)}`
      );
      const data = (await res.json()) as {
        ok?: boolean;
        messages?: ChannelMessageItem[];
        hasMore?: boolean;
        error?: string;
      };
      if (activeChannelRef.current !== targetChannelId) return;
      if (!res.ok || !data.ok) {
        pendingPrependScrollRef.current = null;
        throw new Error(data.error || 'Failed to load older messages.');
      }
      const older = Array.isArray(data.messages) ? data.messages : [];
      setHasMoreOlder(Boolean(data.hasMore));
      if (older.length === 0) {
        pendingPrependScrollRef.current = null;
        return;
      }
      setChannelMessages((prev) => mergeMessagesChronological(older, prev));
    } catch (err) {
      pendingPrependScrollRef.current = null;
      if (activeChannelRef.current === targetChannelId) {
        setMessagesError((err as Error).message);
      }
    } finally {
      if (activeChannelRef.current === targetChannelId) {
        setLoadingOlder(false);
      }
    }
  }, [channelId, channelMessages, hasMoreOlder, loadingOlder]);

  useEffect(() => {
    setChannelMessages([]);
    setHasMoreOlder(false);
    setMessagesError(null);
    if (channelId) {
      void loadLatestMessages(channelId, { scrollBottom: true });
    }
  }, [channelId, loadLatestMessages]);

  useEffect(() => {
    if (!livePolling || !channelId) return;
    const timer = setInterval(() => {
      void loadLatestMessages(channelId, { preserveHistory: true });
    }, 5_000);
    return () => clearInterval(timer);
  }, [livePolling, channelId, loadLatestMessages]);

  useLayoutEffect(() => {
    const container = feedContainerRef.current;
    if (!container) return;

    if (pendingPrependScrollRef.current) {
      const { prevScrollHeight, prevScrollTop } = pendingPrependScrollRef.current;
      pendingPrependScrollRef.current = null;
      const delta = container.scrollHeight - prevScrollHeight;
      container.scrollTop = prevScrollTop + Math.max(0, delta);
      return;
    }

    if (shouldScrollBottomRef.current) {
      shouldScrollBottomRef.current = false;
      container.scrollTop = container.scrollHeight;
    }
  }, [channelMessages]);

  const handleFeedScroll = () => {
    const container = feedContainerRef.current;
    if (!container) return;
    if (container.scrollTop <= 60 && hasMoreOlder && !loadingOlder && !messagesLoading) {
      void loadOlderMessages();
    }
  };

  const scrollToBottom = () => {
    const container = feedContainerRef.current;
    if (container) {
      container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    }
  };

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

  const handleMentionAuthor = (msg: ChannelMessageItem) => {
    const token =
      !msg.isWebhook && /^\d{15,25}$/.test(msg.authorId)
        ? `<@${msg.authorId}> `
        : `@${msg.authorName} `;
    setContent((prev) => (prev ? `${prev}${prev.endsWith(' ') ? '' : ' '}${token}` : token));
    composerRef.current?.focus();
  };

  const handleQuoteMessage = (msg: ChannelMessageItem) => {
    const snippet = (msg.content || '[attachment]').replace(/\n+/g, ' ').slice(0, 140);
    const mention =
      !msg.isWebhook && /^\d{15,25}$/.test(msg.authorId)
        ? `<@${msg.authorId}>`
        : `@${msg.authorName}`;
    const quoted = `> ${msg.authorName}: ${snippet}\n${mention} `;
    setContent((prev) => (prev ? `${prev}\n${quoted}` : quoted));
    composerRef.current?.focus();
  };

  const submitMessage = async () => {
    if (sending) return;
    setError(null);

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
        error?: string;
      };

      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Could not send message to Discord.');
      }

      setSentNotice(
        `Posted as ${data.username || effectivePreviewName} in #${selectedChannel?.name || channelId}`
      );
      setContent('');

      void loadLatestMessages(channelId, {
        preserveHistory: true,
        scrollBottom: true,
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitMessage();
  };

  return (
    <div className="flex-1 min-h-0 flex bg-[#313338] text-slate-100 overflow-hidden relative">
      {/* Mobile Channel Drawer Backdrop */}
      {mobileChannelsOpen && (
        <div
          className="fixed inset-0 z-20 bg-black/60 md:hidden"
          onClick={() => setMobileChannelsOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Left Channel Rail */}
      <aside
        className={`fixed md:static inset-y-0 left-0 z-30 w-64 bg-[#2b2d31] border-r border-[#1e1f22] flex flex-col shrink-0 transition-transform md:translate-x-0 ${
          mobileChannelsOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {/* Server Selector Header */}
        <div className="h-12 px-3 border-b border-[#1e1f22] flex items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <select
              value={guildId}
              onChange={(e) => setGuildId(e.target.value)}
              aria-label="Discord Server"
              className="w-full appearance-none bg-transparent hover:bg-[#35373c] rounded-md px-2 py-1.5 pr-7 text-sm font-semibold text-white truncate cursor-pointer focus:outline-none"
            >
              {discordGuilds.length === 0 ? (
                <option value="" className="bg-slate-900">
                  No Discord servers
                </option>
              ) : (
                discordGuilds.map((g) => (
                  <option key={g.id} value={g.id} className="bg-slate-900 text-slate-100">
                    {g.name}
                  </option>
                ))
              )}
            </select>
            <ChevronDown className="w-4 h-4 text-slate-400 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" />
          </div>

          <button
            type="button"
            onClick={() => void loadChannels(guildId)}
            disabled={channelsLoading || !guildId}
            title="Refresh channels"
            className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-[#35373c] disabled:opacity-40 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${channelsLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {/* Text Channels List */}
        <div className="flex-1 overflow-y-auto px-2 py-3 space-y-0.5">
          <div className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Text Channels
          </div>
          {channelsLoading && channels.length === 0 ? (
            <div className="px-2 py-4 text-xs text-slate-400">Loading channels...</div>
          ) : channels.length === 0 ? (
            <div className="px-2 py-4 text-xs text-slate-400">
              No channels available in this server.
            </div>
          ) : (
            channels.map((ch) => {
              const active = ch.id === channelId;
              return (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => {
                    setChannelId(ch.id);
                    setMobileChannelsOpen(false);
                  }}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-sm transition-colors text-left ${
                    active
                      ? 'bg-[#404249] text-white font-medium'
                      : 'text-[#949ba4] hover:bg-[#35373c] hover:text-slate-200'
                  }`}
                >
                  <Hash className="w-4 h-4 shrink-0 text-[#80848e]" />
                  <span className="truncate">{ch.name}</span>
                </button>
              );
            })
          )}
        </div>

        {/* Bottom Active Sender Status Strip (Discord User Dock) */}
        <div className="px-3 py-2.5 bg-[#232428] border-t border-[#1e1f22] flex items-center gap-2.5">
          <div className="shrink-0">
            {effectivePreviewAvatar ? (
              <img
                src={effectivePreviewAvatar}
                alt={`${effectivePreviewName} avatar`}
                referrerPolicy="no-referrer"
                className="w-8 h-8 rounded-full object-cover bg-slate-700"
              />
            ) : (
              <CharacterAvatar
                name={effectivePreviewName}
                avatarUrl={null}
                size="sm"
                shape="circle"
              />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold text-white truncate">
              {effectivePreviewName}
            </div>
            <div className="text-[11px] text-slate-400 truncate">
              {muteReplies ? 'Replies ignored by AI' : 'Replies trigger AI'}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setIdentityExpanded((v) => !v)}
            title="Toggle sender controls"
            className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-[#35373c] transition-colors"
          >
            <SlidersHorizontal className="w-4 h-4" />
          </button>
        </div>
      </aside>

      {/* Main Discord Channel Workspace */}
      <section className="flex-1 min-w-0 flex flex-col bg-[#313338]">
        {/* Channel Top Header */}
        <header className="h-12 px-4 border-b border-[#1e1f22] flex items-center justify-between gap-3 shrink-0 bg-[#313338]">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileChannelsOpen(true)}
              aria-label="Open channels list"
              className="p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-[#383a40] md:hidden"
            >
              <PanelLeft className="w-4 h-4" />
            </button>
            <Hash className="w-5 h-5 text-[#80848e] shrink-0" />
            <h2 className="font-semibold text-sm sm:text-base text-white truncate">
              {selectedChannel ? selectedChannel.name : 'Select a channel'}
            </h2>
            <span className="hidden sm:inline text-xs text-slate-400 shrink-0">
              · {channelMessages.length} loaded
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer select-none px-2 py-1 rounded-md hover:bg-[#383a40]">
              <input
                type="checkbox"
                checked={livePolling}
                onChange={(e) => setLivePolling(e.target.checked)}
                className="rounded border-slate-600 bg-[#1e1f22] text-indigo-500 focus:ring-indigo-500"
              />
              <span>Live</span>
            </label>

            <button
              type="button"
              onClick={() =>
                channelId &&
                void loadLatestMessages(channelId, {
                  preserveHistory: true,
                  scrollBottom: true,
                })
              }
              disabled={!channelId || messagesLoading}
              aria-label="Refresh messages"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#2b2d31] hover:bg-[#383a40] disabled:opacity-40 text-xs font-medium text-slate-200 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${messagesLoading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Refresh</span>
            </button>

            <button
              type="button"
              onClick={scrollToBottom}
              disabled={channelMessages.length === 0}
              aria-label="Jump to latest"
              title="Jump to latest"
              className="p-1.5 rounded-md bg-[#2b2d31] hover:bg-[#383a40] disabled:opacity-40 text-slate-200 transition-colors"
            >
              <ArrowDown className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setIdentityExpanded((v) => !v)}
              aria-label="Bot Setup"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                identityExpanded
                  ? 'bg-indigo-600 text-white'
                  : 'bg-[#2b2d31] hover:bg-[#383a40] text-slate-200'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Bot Setup</span>
            </button>
          </div>
        </header>

        {/* Inline Error / Notice Bar */}
        {(error || messagesError || sentNotice) && (
          <div className="px-4 pt-2.5 shrink-0 space-y-2">
            {(error || messagesError) && (
              <div
                role="alert"
                className="px-3.5 py-2 rounded-lg bg-red-950/75 border border-red-800/70 text-xs text-red-200 flex items-center justify-between gap-3"
              >
                <span>{error || messagesError}</span>
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setMessagesError(null);
                  }}
                  className="text-red-300 hover:text-white shrink-0"
                >
                  Dismiss
                </button>
              </div>
            )}
            {sentNotice && (
              <div className="px-3.5 py-2 rounded-lg bg-emerald-950/60 border border-emerald-800/70 text-xs text-emerald-200 flex items-center gap-2">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span>{sentNotice}</span>
              </div>
            )}
          </div>
        )}

        {/* Scrollable Discord Messages Feed */}
        <div
          ref={feedContainerRef}
          onScroll={handleFeedScroll}
          className="flex-1 overflow-y-auto px-4 py-3 space-y-0.5"
        >
          {hasMoreOlder && (
            <div className="flex justify-center py-2">
              <button
                type="button"
                onClick={() => void loadOlderMessages()}
                disabled={loadingOlder}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-[#2b2d31] hover:bg-[#383a40] border border-[#1e1f22] text-xs font-medium text-slate-200 disabled:opacity-60 transition-colors"
              >
                <ChevronUp className="w-3.5 h-3.5" />
                {loadingOlder ? 'Loading older 100 messages...' : 'Load older 100 messages'}
              </button>
            </div>
          )}

          {!channelId ? (
            <div className="h-full flex items-center justify-center text-sm text-slate-400">
              Select a channel from the left sidebar to read and send messages.
            </div>
          ) : messagesLoading && channelMessages.length === 0 ? (
            <div className="h-full flex items-center justify-center text-sm text-slate-400">
              Loading latest 100 messages from #{selectedChannel?.name || channelId}...
            </div>
          ) : channelMessages.length === 0 ? (
            <div className="h-full flex items-center justify-center text-sm text-slate-400">
              No messages in #{selectedChannel?.name || channelId} yet.
            </div>
          ) : (
            channelMessages.map((msg, idx) => {
              const grouped = shouldGroupWithPrevious(channelMessages[idx - 1], msg);
              return (
                <div
                  key={msg.id}
                  className={`group relative rounded px-2 py-0.5 hover:bg-[#2e3035] transition-colors ${
                    grouped ? 'mt-0' : 'mt-3.5 pt-1'
                  }`}
                >
                  {/* Discord-style Reply Reference Line */}
                  {msg.replyTo && (
                    <div className="flex items-center gap-1.5 pl-4 mb-1 text-xs text-[#b5bac1] min-w-0">
                      <span
                        className="w-5 h-2.5 border-l-2 border-t-2 border-[#4e5058] rounded-tl-md shrink-0 mt-1"
                        aria-hidden="true"
                      />
                      <span className="font-medium text-white shrink-0">
                        {msg.replyTo.authorName}
                      </span>
                      <span className="truncate opacity-80">
                        {msg.replyTo.content || '[attachment]'}
                      </span>
                    </div>
                  )}

                  <div className="flex items-start gap-3.5">
                    {/* Avatar or Compact Grouped Timestamp */}
                    {grouped ? (
                      <div className="w-10 shrink-0 text-right pr-1 select-none">
                        <span className="opacity-0 group-hover:opacity-100 text-[10px] text-[#949ba4] font-mono leading-5">
                          {formatShortTime(msg.timestamp)}
                        </span>
                      </div>
                    ) : (
                      <div className="w-10 shrink-0 mt-0.5">
                        {msg.authorAvatarUrl ? (
                          <img
                            src={msg.authorAvatarUrl}
                            alt={`${msg.authorName} avatar`}
                            referrerPolicy="no-referrer"
                            className="w-10 h-10 rounded-full object-cover bg-[#2b2d31]"
                          />
                        ) : (
                          <CharacterAvatar
                            name={msg.authorName}
                            avatarUrl={null}
                            size="md"
                            shape="circle"
                          />
                        )}
                      </div>
                    )}

                    {/* Message Body */}
                    <div className="min-w-0 flex-1">
                      {!grouped && (
                        <div className="flex items-center gap-1.5 flex-wrap leading-snug">
                          <span className="text-[15px] font-medium text-white">
                            {msg.authorName}
                          </span>
                          {msg.isBot && (
                            <span className="px-1.5 py-[1px] rounded bg-[#5865F2] text-[10px] font-semibold uppercase tracking-wide text-white leading-tight">
                              APP
                            </span>
                          )}
                          <span className="text-[11px] text-[#949ba4] ml-0.5">
                            {formatDiscordTimestamp(msg.timestamp)}
                          </span>
                        </div>
                      )}

                      {msg.content && (
                        <p className="text-[15px] leading-[1.375rem] text-[#dbdee1] whitespace-pre-wrap break-words">
                          {msg.content}
                        </p>
                      )}

                      {msg.attachments.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap gap-2">
                          {msg.attachments.map((att) =>
                            att.isImage ? (
                              <a
                                key={att.id}
                                href={att.url}
                                target="_blank"
                                rel="noreferrer"
                                className="block rounded-lg overflow-hidden border border-[#1e1f22] max-w-sm"
                              >
                                <img
                                  src={att.url}
                                  alt={att.filename}
                                  referrerPolicy="no-referrer"
                                  className="max-h-60 object-contain bg-[#2b2d31]"
                                />
                              </a>
                            ) : (
                              <a
                                key={att.id}
                                href={att.url}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center px-3 py-1.5 rounded-md bg-[#2b2d31] border border-[#1e1f22] text-xs text-indigo-300 hover:text-indigo-200"
                              >
                                {att.filename}
                              </a>
                            )
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Floating Hover Actions */}
                  <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute -top-2.5 right-3 flex items-center bg-[#2b2d31] border border-[#1e1f22] rounded-md shadow-md overflow-hidden">
                    <button
                      type="button"
                      onClick={() => handleMentionAuthor(msg)}
                      title={`Mention ${msg.authorName}`}
                      className="p-1.5 text-slate-300 hover:text-white hover:bg-[#383a40] transition-colors"
                    >
                      <AtSign className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQuoteMessage(msg)}
                      title={`Quote ${msg.authorName}`}
                      className="p-1.5 text-slate-300 hover:text-white hover:bg-[#383a40] transition-colors"
                    >
                      <Quote className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Bottom Docked Identity Controls + Discord Message Bar */}
        <form
          onSubmit={handleFormSubmit}
          className="px-4 pb-4 pt-2 border-t border-[#26282c] bg-[#313338] shrink-0 space-y-2.5"
        >
          {identityExpanded && (
            <div className="bg-[#2b2d31] border border-[#1e1f22] rounded-lg p-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                {/* Identity Mode Switcher */}
                <div className="inline-flex items-center gap-1 p-1 rounded-md bg-[#1e1f22]">
                  <button
                    type="button"
                    onClick={() => setMode('character')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                      mode === 'character'
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Sparkles className="w-3 h-3" />
                    Saved Character
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('custom')}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                      mode === 'custom'
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <UserCog className="w-3 h-3" />
                    Custom Name & Avatar
                  </button>
                </div>

                {/* Mute AI Replies Toggle (ON by default) */}
                <div className="flex items-center justify-between sm:justify-end gap-2.5 w-full sm:w-auto">
                  <div className="text-left sm:text-right">
                    <div className="text-xs font-medium text-slate-200">
                      Don&apos;t send replies to AI
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {muteReplies
                        ? 'Replies won’t trigger AI'
                        : mode === 'character' && selectedCharacter
                          ? `Replies trigger ${selectedCharacter.name}`
                          : 'Replies not blocked by ID'}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={muteReplies}
                    aria-label="Don't send replies to AI"
                    onClick={() => setMuteReplies((v) => !v)}
                    className={`relative inline-flex h-5 w-10 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
                      muteReplies
                        ? 'bg-indigo-600 border-indigo-500'
                        : 'bg-slate-700 border-slate-600'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                        muteReplies ? 'translate-x-5' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>
              </div>

              {mode === 'character' ? (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <select
                    value={selectedCharacterId}
                    onChange={(e) => {
                      setSelectedCharacterId(e.target.value);
                      setCharacterDisplayName('');
                      setCharacterAvatarOverride('');
                    }}
                    aria-label="Choose saved character"
                    className="px-2.5 py-1.5 rounded-md bg-[#1e1f22] border border-[#383a40] text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                  >
                    {characters.length === 0 ? (
                      <option value="">No saved characters</option>
                    ) : (
                      characters.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))
                    )}
                  </select>

                  <input
                    type="text"
                    maxLength={80}
                    value={characterDisplayName}
                    onChange={(e) => setCharacterDisplayName(e.target.value)}
                    placeholder={`Name override (${selectedCharacter?.name || 'optional'})`}
                    className="px-2.5 py-1.5 rounded-md bg-[#1e1f22] border border-[#383a40] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                  />

                  <input
                    type="url"
                    maxLength={1024}
                    value={characterAvatarOverride}
                    onChange={(e) => setCharacterAvatarOverride(e.target.value)}
                    placeholder="Avatar URL override (optional https://)"
                    className="px-2.5 py-1.5 rounded-md bg-[#1e1f22] border border-[#383a40] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    maxLength={80}
                    value={customName}
                    onChange={(e) => setCustomName(e.target.value)}
                    placeholder="Bot display name (required)"
                    className="px-2.5 py-1.5 rounded-md bg-[#1e1f22] border border-[#383a40] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                  />

                  <input
                    type="url"
                    maxLength={1024}
                    value={customAvatarUrl}
                    onChange={(e) => setCustomAvatarUrl(e.target.value)}
                    placeholder="Avatar image URL (https://...)"
                    className="px-2.5 py-1.5 rounded-md bg-[#1e1f22] border border-[#383a40] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              )}
            </div>
          )}

          {/* Discord Chat Input Bar */}
          <div className="flex items-end gap-2.5 bg-[#383a40] rounded-lg px-3 py-2 border border-transparent focus-within:border-indigo-500/70">
            <div className="shrink-0 mb-0.5">
              {effectivePreviewAvatar ? (
                <img
                  src={effectivePreviewAvatar}
                  alt={effectivePreviewName}
                  referrerPolicy="no-referrer"
                  className="w-7 h-7 rounded-full object-cover bg-[#2b2d31]"
                />
              ) : (
                <CharacterAvatar
                  name={effectivePreviewName}
                  avatarUrl={null}
                  size="sm"
                  shape="circle"
                />
              )}
            </div>

            <textarea
              ref={composerRef}
              rows={Math.min(5, Math.max(1, content.split('\n').length))}
              maxLength={2000}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void submitMessage();
                }
              }}
              placeholder={`Message #${selectedChannel?.name || 'channel'} as ${effectivePreviewName}`}
              className="flex-1 bg-transparent text-sm text-[#dbdee1] placeholder:text-[#949ba4] focus:outline-none resize-none max-h-36 py-1"
            />

            <div className="flex items-center gap-2 shrink-0 mb-0.5">
              <span
                className={`text-[11px] font-mono ${
                  content.length > 1850 ? 'text-amber-400' : 'text-[#949ba4]'
                }`}
              >
                {content.length}/2000
              </span>
              <button
                type="submit"
                disabled={sending || !channelId || !content.trim()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-medium text-white transition-colors"
              >
                <Send className="w-3.5 h-3.5" />
                {sending ? 'Sending' : 'Send'}
              </button>
            </div>
          </div>
        </form>
      </section>
    </div>
  );
}
