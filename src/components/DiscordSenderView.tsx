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
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Hash,
  Layers,
  PanelLeft,
  Quote,
  RefreshCw,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  UserCog,
  Users,
  X,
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

type IdentityMode = 'character' | 'all_characters' | 'custom';
type ChannelTargetScope = 'current' | 'all' | 'selected';

interface GuildMemberOption {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  isBot: boolean;
}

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
  const [excludedCharacterIds, setExcludedCharacterIds] = useState<string[]>([]);
  const [characterDisplayName, setCharacterDisplayName] = useState<string>('');
  const [characterAvatarOverride, setCharacterAvatarOverride] = useState<string>('');
  const [muteReplies, setMuteReplies] = useState<boolean>(true);
  const [identityExpanded, setIdentityExpanded] = useState<boolean>(true);

  const [channelScope, setChannelScope] = useState<ChannelTargetScope>('current');
  const [pickedChannelIds, setPickedChannelIds] = useState<string[]>([]);

  const [guildMembers, setGuildMembers] = useState<GuildMemberOption[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false);
  const [memberSearch, setMemberSearch] = useState('');
  const [mentionTarget, setMentionTarget] = useState<GuildMemberOption | null>(null);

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
  const mentionBoxRef = useRef<HTMLDivElement | null>(null);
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
    setPickedChannelIds([]);
    setMentionTarget(null);
  }, [guildId, loadChannels]);

  const loadGuildMembers = useCallback(async (targetGuild: string) => {
    if (!targetGuild) {
      setGuildMembers([]);
      return;
    }
    setMembersLoading(true);
    try {
      const res = await apiFetch(
        `/api/discord/members?guildId=${encodeURIComponent(targetGuild)}`
      );
      if (!res.ok) return;
      const data = (await res.json()) as { members?: GuildMemberOption[] };
      setGuildMembers(Array.isArray(data.members) ? data.members : []);
    } catch {
      // Non-fatal; channel author fallback remains available
    } finally {
      setMembersLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGuildMembers(guildId);
  }, [guildId, loadGuildMembers]);

  useEffect(() => {
    if (!mentionPickerOpen) return;
    const handleOutside = (ev: MouseEvent) => {
      if (mentionBoxRef.current && !mentionBoxRef.current.contains(ev.target as Node)) {
        setMentionPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [mentionPickerOpen]);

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

  const serverCharacters = useMemo(
    () =>
      characters.filter((c) => !guildId || c.guild_id === guildId || c.guild_id === null),
    [characters, guildId]
  );

  const selectedCharacter = useMemo(
    () => characters.find((c) => c.id === selectedCharacterId) ?? null,
    [characters, selectedCharacterId]
  );

  const activeAllCharacters = useMemo(() => {
    const excluded = new Set(excludedCharacterIds);
    return serverCharacters.filter((c) => !excluded.has(c.id));
  }, [serverCharacters, excludedCharacterIds]);

  const selectedChannel = useMemo(
    () => channels.find((c) => c.id === channelId) ?? null,
    [channels, channelId]
  );

  const targetChannelIds = useMemo(() => {
    if (channelScope === 'all') return channels.map((c) => c.id);
    if (channelScope === 'selected') {
      const validIds = new Set(channels.map((c) => c.id));
      return pickedChannelIds.filter((id) => validIds.has(id));
    }
    return channelId ? [channelId] : [];
  }, [channelScope, channels, pickedChannelIds, channelId]);

  const targetSenderCount = useMemo(() => {
    if (mode === 'all_characters') return activeAllCharacters.length;
    return 1;
  }, [mode, activeAllCharacters.length]);

  const totalPlannedDispatches = targetChannelIds.length * targetSenderCount;
  const isBroadcastMode =
    channelScope !== 'current' || mode === 'all_characters' || Boolean(mentionTarget);

  const mergedMentionCandidates = useMemo(() => {
    const byId = new Map<string, GuildMemberOption>();
    for (const m of guildMembers) {
      byId.set(m.id, m);
    }
    for (const msg of channelMessages) {
      if (msg.isWebhook || !/^\d{15,25}$/.test(msg.authorId)) continue;
      if (!byId.has(msg.authorId)) {
        byId.set(msg.authorId, {
          id: msg.authorId,
          username: msg.authorUsername || msg.authorName,
          displayName: msg.authorName,
          avatarUrl: msg.authorAvatarUrl,
          isBot: msg.isBot,
        });
      }
    }
    const q = memberSearch.trim().toLowerCase();
    return Array.from(byId.values())
      .filter((m) => {
        if (!q) return true;
        return (
          m.displayName.toLowerCase().includes(q) ||
          m.username.toLowerCase().includes(q) ||
          m.id.includes(q)
        );
      })
      .sort((a, b) => {
        if (a.isBot !== b.isBot) return a.isBot ? 1 : -1;
        return a.displayName.localeCompare(b.displayName);
      });
  }, [guildMembers, channelMessages, memberSearch]);

  const effectivePreviewName =
    mode === 'all_characters'
      ? `All Characters (${activeAllCharacters.length})`
      : mode === 'character'
        ? characterDisplayName.trim() || selectedCharacter?.name || 'Character'
        : customName.trim() || 'Custom Bot';

  const effectivePreviewAvatar = useMemo(() => {
    if (mode === 'all_characters') {
      return sanitizePreviewAvatar(activeAllCharacters[0]?.avatar_url);
    }
    if (mode === 'character') {
      const override = characterAvatarOverride.trim();
      if (override) return sanitizePreviewAvatar(override);
      return sanitizePreviewAvatar(selectedCharacter?.avatar_url);
    }
    return sanitizePreviewAvatar(customAvatarUrl);
  }, [mode, activeAllCharacters, characterAvatarOverride, selectedCharacter, customAvatarUrl]);

  const handleMentionAuthor = (msg: ChannelMessageItem) => {
    if (!msg.isWebhook && /^\d{15,25}$/.test(msg.authorId)) {
      setMentionTarget({
        id: msg.authorId,
        username: msg.authorUsername || msg.authorName,
        displayName: msg.authorName,
        avatarUrl: msg.authorAvatarUrl,
        isBot: msg.isBot,
      });
      setIdentityExpanded(true);
      composerRef.current?.focus();
      return;
    }
    const token = `@${msg.authorName} `;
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

  const togglePickedChannel = (cid: string) => {
    setPickedChannelIds((prev) =>
      prev.includes(cid) ? prev.filter((id) => id !== cid) : [...prev, cid]
    );
  };

  const toggleExcludedCharacter = (charId: string) => {
    setExcludedCharacterIds((prev) =>
      prev.includes(charId) ? prev.filter((id) => id !== charId) : [...prev, charId]
    );
  };

  const submitMessage = async () => {
    if (sending) return;
    setError(null);

    if (targetChannelIds.length === 0) {
      setError(
        channelScope === 'selected'
          ? 'Pick at least one channel to send to.'
          : 'Select a Discord channel first.'
      );
      return;
    }
    if (!content.trim() && !mentionTarget) {
      setError('Type a message or select a user to mention.');
      return;
    }
    const effectiveLen =
      (mentionTarget && !content.includes(`<@${mentionTarget.id}>`)
        ? `<@${mentionTarget.id}> `.length
        : 0) + content.trim().length;
    if (effectiveLen > 2000) {
      setError('Discord messages cannot exceed 2,000 characters.');
      return;
    }

    if (mode === 'character' && !selectedCharacter) {
      setError('Select a character or switch to Custom Name & Avatar.');
      return;
    }
    if (mode === 'all_characters' && activeAllCharacters.length === 0) {
      setError('Select at least one character to speak.');
      return;
    }
    if (mode === 'custom' && !customName.trim()) {
      setError('Enter a bot display name.');
      return;
    }
    if (totalPlannedDispatches > 100) {
      setError(
        `Batch too large (${totalPlannedDispatches} messages). Pick fewer channels or characters (max 100 per send).`
      );
      return;
    }

    setSending(true);
    try {
      if (!isBroadcastMode) {
        const payload =
          mode === 'character' && selectedCharacter
            ? {
                guildId: guildId || undefined,
                channelId: targetChannelIds[0],
                characterId: selectedCharacter.id,
                username: characterDisplayName.trim() || selectedCharacter.name,
                avatarUrl: characterAvatarOverride.trim() || undefined,
                useCharacterAvatar: true,
                muteReplies,
                content,
              }
            : {
                guildId: guildId || undefined,
                channelId: targetChannelIds[0],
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
          `Posted as ${data.username || effectivePreviewName} in #${selectedChannel?.name || targetChannelIds[0]}`
        );
        setContent('');

        void loadLatestMessages(targetChannelIds[0], {
          preserveHistory: true,
          scrollBottom: true,
        });
        return;
      }

      const broadcastPayload: Record<string, unknown> = {
        guildId: guildId || undefined,
        channelIds: targetChannelIds,
        allChannels: channelScope === 'all',
        mentionUserId: mentionTarget?.id || undefined,
        muteReplies,
        content,
      };

      if (mode === 'all_characters') {
        if (activeAllCharacters.length === serverCharacters.length) {
          broadcastPayload.allCharacters = true;
        } else {
          broadcastPayload.characterIds = activeAllCharacters.map((c) => c.id);
        }
      } else if (mode === 'character' && selectedCharacter) {
        broadcastPayload.characterId = selectedCharacter.id;
        broadcastPayload.username = characterDisplayName.trim() || selectedCharacter.name;
        broadcastPayload.avatarUrl = characterAvatarOverride.trim() || undefined;
        broadcastPayload.useCharacterAvatar = true;
      } else {
        broadcastPayload.username = customName.trim();
        broadcastPayload.avatarUrl = customAvatarUrl.trim() || undefined;
      }

      const res = await apiFetch('/api/discord/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(broadcastPayload),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        sentCount?: number;
        totalAttempted?: number;
        failedCount?: number;
        error?: string;
      };

      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Broadcast failed.');
      }

      const chLabel =
        channelScope === 'all'
          ? `all ${targetChannelIds.length} channels`
          : targetChannelIds.length === 1
            ? `#${selectedChannel?.name || targetChannelIds[0]}`
            : `${targetChannelIds.length} channels`;
      const failNote =
        data.failedCount && data.failedCount > 0 ? ` (${data.failedCount} failed)` : '';
      setSentNotice(
        `Sent ${data.sentCount ?? totalPlannedDispatches} message${
          (data.sentCount ?? totalPlannedDispatches) === 1 ? '' : 's'
        } across ${chLabel}${failNote}`
      );
      setContent('');

      if (channelId && targetChannelIds.includes(channelId)) {
        void loadLatestMessages(channelId, {
          preserveHistory: true,
          scrollBottom: true,
        });
      }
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
              {/* Row 1: Who is speaking + Mute AI Replies switch */}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-md bg-[#1e1f22]">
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
                    onClick={() => setMode('all_characters')}
                    disabled={serverCharacters.length === 0}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium transition-colors disabled:opacity-40 ${
                      mode === 'all_characters'
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Users className="w-3 h-3" />
                    All Characters ({serverCharacters.length})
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
                        : mode === 'all_characters'
                          ? 'Replies trigger each character'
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

              {/* Row 2: Where to send (This / All / Pick Channels) + @Mention User Picker */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[#1e1f22]/80">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-slate-400 mr-0.5">
                    Target:
                  </span>
                  <div className="inline-flex items-center gap-1 p-0.5 rounded-md bg-[#1e1f22]">
                    <button
                      type="button"
                      onClick={() => setChannelScope('current')}
                      className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                        channelScope === 'current'
                          ? 'bg-[#404249] text-white'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      This Channel
                    </button>
                    <button
                      type="button"
                      onClick={() => setChannelScope('all')}
                      disabled={channels.length === 0}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium transition-colors disabled:opacity-40 ${
                        channelScope === 'all'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Layers className="w-3 h-3" />
                      All Channels ({channels.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setChannelScope('selected');
                        if (pickedChannelIds.length === 0 && channelId) {
                          setPickedChannelIds([channelId]);
                        }
                      }}
                      disabled={channels.length === 0}
                      className={`px-2.5 py-1 rounded text-xs font-medium transition-colors disabled:opacity-40 ${
                        channelScope === 'selected'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Pick Channels
                      {channelScope === 'selected' ? ` (${targetChannelIds.length})` : ''}
                    </button>
                  </div>
                </div>

                {/* @Mention Any User Picker */}
                <div className="relative flex items-center gap-1.5" ref={mentionBoxRef}>
                  <button
                    type="button"
                    onClick={() => setMentionPickerOpen((v) => !v)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium transition-colors ${
                      mentionTarget
                        ? 'bg-indigo-600/20 border-indigo-500/60 text-indigo-200 hover:bg-indigo-600/30'
                        : 'bg-[#1e1f22] border-[#383a40] text-slate-300 hover:text-white hover:border-slate-500'
                    }`}
                  >
                    <AtSign className="w-3.5 h-3.5" />
                    {mentionTarget
                      ? `Mentioning @${mentionTarget.displayName}`
                      : 'Mention User'}
                  </button>
                  {mentionTarget && (
                    <button
                      type="button"
                      onClick={() => setMentionTarget(null)}
                      aria-label="Clear mentioned user"
                      title="Clear mentioned user"
                      className="p-1 rounded-md bg-[#1e1f22] border border-[#383a40] text-slate-400 hover:text-white"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}

                  {mentionPickerOpen && (
                    <div className="absolute right-0 bottom-full mb-2 w-72 bg-[#1e1f22] border border-[#383a40] rounded-lg shadow-2xl z-40 overflow-hidden">
                      <div className="p-2 border-b border-[#2b2d31] flex items-center gap-2">
                        <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <input
                          type="text"
                          value={memberSearch}
                          onChange={(e) => setMemberSearch(e.target.value)}
                          placeholder="Search name or paste User ID..."
                          autoFocus
                          className="w-full bg-transparent text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => void loadGuildMembers(guildId)}
                          title="Reload members"
                          className="text-slate-400 hover:text-white"
                        >
                          <RefreshCw
                            className={`w-3 h-3 ${membersLoading ? 'animate-spin' : ''}`}
                          />
                        </button>
                      </div>

                      <div className="max-h-52 overflow-y-auto p-1 space-y-0.5">
                        {/^\d{15,25}$/.test(memberSearch.trim()) &&
                          !mergedMentionCandidates.some(
                            (m) => m.id === memberSearch.trim()
                          ) && (
                            <button
                              type="button"
                              onClick={() => {
                                const rawId = memberSearch.trim();
                                setMentionTarget({
                                  id: rawId,
                                  username: rawId,
                                  displayName: rawId,
                                  avatarUrl: null,
                                  isBot: false,
                                });
                                setMentionPickerOpen(false);
                                setMemberSearch('');
                              }}
                              className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-left text-xs text-indigo-300 hover:bg-[#2b2d31]"
                            >
                              <AtSign className="w-3.5 h-3.5 shrink-0" />
                              <span className="truncate">
                                Mention User ID {memberSearch.trim()}
                              </span>
                            </button>
                          )}

                        {mergedMentionCandidates.length === 0 ? (
                          <div className="px-2.5 py-3 text-[11px] text-slate-400">
                            {membersLoading
                              ? 'Loading server members...'
                              : 'No matching users found. Paste any numeric Discord User ID above to mention them.'}
                          </div>
                        ) : (
                          mergedMentionCandidates.slice(0, 40).map((member) => {
                            const selected = mentionTarget?.id === member.id;
                            return (
                              <button
                                key={member.id}
                                type="button"
                                onClick={() => {
                                  setMentionTarget(member);
                                  setMentionPickerOpen(false);
                                }}
                                className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-left text-xs transition-colors ${
                                  selected
                                    ? 'bg-indigo-600/25 text-white'
                                    : 'text-slate-200 hover:bg-[#2b2d31]'
                                }`}
                              >
                                {member.avatarUrl ? (
                                  <img
                                    src={member.avatarUrl}
                                    alt=""
                                    referrerPolicy="no-referrer"
                                    className="w-5 h-5 rounded-full object-cover shrink-0"
                                  />
                                ) : (
                                  <CharacterAvatar
                                    name={member.displayName}
                                    avatarUrl={null}
                                    size="sm"
                                    shape="circle"
                                  />
                                )}
                                <div className="min-w-0 flex-1">
                                  <div className="truncate font-medium">
                                    {member.displayName}
                                  </div>
                                  <div className="truncate text-[10px] text-slate-400">
                                    @{member.username}
                                  </div>
                                </div>
                                {selected && <Check className="w-3.5 h-3.5 text-indigo-400 shrink-0" />}
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Pick Channels Checklist (only when 'Pick Channels' is selected) */}
              {channelScope === 'selected' && channels.length > 0 && (
                <div className="p-2 rounded-md bg-[#1e1f22] border border-[#383a40] space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>
                      Select channels ({targetChannelIds.length} of {channels.length})
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setPickedChannelIds(channels.map((c) => c.id))}
                        className="text-indigo-400 hover:text-indigo-300"
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        onClick={() => setPickedChannelIds([])}
                        className="text-slate-400 hover:text-slate-200"
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                    {channels.map((ch) => {
                      const checked = pickedChannelIds.includes(ch.id);
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => togglePickedChannel(ch.id)}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs border transition-colors ${
                            checked
                              ? 'bg-indigo-600/25 border-indigo-500 text-white'
                              : 'bg-[#2b2d31] border-[#383a40] text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          <Hash className="w-3 h-3 shrink-0" />
                          <span>{ch.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Row 3: Identity Details */}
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
              ) : mode === 'all_characters' ? (
                <div className="p-2 rounded-md bg-[#1e1f22] border border-[#383a40] space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>
                      Characters speaking ({activeAllCharacters.length} of{' '}
                      {serverCharacters.length})
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setExcludedCharacterIds([])}
                        className="text-indigo-400 hover:text-indigo-300"
                      >
                        All
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setExcludedCharacterIds(serverCharacters.map((c) => c.id))
                        }
                        className="text-slate-400 hover:text-slate-200"
                      >
                        None
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                    {serverCharacters.map((char) => {
                      const included = !excludedCharacterIds.includes(char.id);
                      const thumb = sanitizePreviewAvatar(char.avatar_url);
                      return (
                        <button
                          key={char.id}
                          type="button"
                          onClick={() => toggleExcludedCharacter(char.id)}
                          className={`inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs border transition-colors ${
                            included
                              ? 'bg-indigo-600/25 border-indigo-500 text-white'
                              : 'bg-[#2b2d31] border-[#383a40] text-slate-500 hover:text-slate-300'
                          }`}
                        >
                          {thumb ? (
                            <img
                              src={thumb}
                              alt=""
                              className="w-4 h-4 rounded-full object-cover shrink-0"
                            />
                          ) : (
                            <span className="w-4 h-4 rounded-full bg-slate-700 text-[9px] flex items-center justify-center shrink-0">
                              {char.name.slice(0, 1).toUpperCase()}
                            </span>
                          )}
                          <span>{char.name}</span>
                        </button>
                      );
                    })}
                  </div>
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

              {/* Quiet Broadcast Summary Line */}
              {(isBroadcastMode || totalPlannedDispatches > 1) && (
                <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-1.5">
                  <span className="text-slate-200 font-medium">
                    {totalPlannedDispatches} message{totalPlannedDispatches === 1 ? '' : 's'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {targetSenderCount} sender{targetSenderCount === 1 ? '' : 's'} ×{' '}
                    {targetChannelIds.length} channel{targetChannelIds.length === 1 ? '' : 's'}
                  </span>
                  {mentionTarget && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-indigo-300">
                        Mentions @{mentionTarget.displayName}
                      </span>
                    </>
                  )}
                  {totalPlannedDispatches > 1 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Click Send or press Ctrl+Enter</span>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Discord Chat Input Bar */}
          <div className="flex items-end gap-2.5 bg-[#383a40] rounded-lg px-3 py-2 border border-transparent focus-within:border-indigo-500/70">
            <div className="shrink-0 mb-0.5">
              {mode === 'all_characters' && activeAllCharacters.length > 1 ? (
                <div className="flex -space-x-2">
                  {activeAllCharacters.slice(0, 3).map((char) => {
                    const thumb = sanitizePreviewAvatar(char.avatar_url);
                    return thumb ? (
                      <img
                        key={char.id}
                        src={thumb}
                        alt={char.name}
                        referrerPolicy="no-referrer"
                        className="w-6 h-6 rounded-full object-cover ring-2 ring-[#383a40] bg-[#2b2d31]"
                      />
                    ) : (
                      <div
                        key={char.id}
                        className="w-6 h-6 rounded-full ring-2 ring-[#383a40] bg-indigo-600 text-[10px] font-semibold text-white flex items-center justify-center"
                      >
                        {char.name.slice(0, 1).toUpperCase()}
                      </div>
                    );
                  })}
                </div>
              ) : effectivePreviewAvatar ? (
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
                const isMulti = totalPlannedDispatches > 1;
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  (!isMulti || e.ctrlKey || e.metaKey)
                ) {
                  e.preventDefault();
                  void submitMessage();
                }
              }}
              placeholder={
                mentionTarget
                  ? `Message for @${mentionTarget.displayName} (or leave blank to ping)...`
                  : channelScope === 'all'
                    ? `Broadcast to all ${channels.length} channels as ${effectivePreviewName}`
                    : channelScope === 'selected'
                      ? `Send to ${targetChannelIds.length} channels as ${effectivePreviewName}`
                      : `Message #${selectedChannel?.name || 'channel'} as ${effectivePreviewName}`
              }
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
                disabled={
                  sending ||
                  targetChannelIds.length === 0 ||
                  (!content.trim() && !mentionTarget) ||
                  (mode === 'all_characters' && activeAllCharacters.length === 0)
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-medium text-white transition-colors"
              >
                <Send className="w-3.5 h-3.5" />
                {sending
                  ? 'Sending'
                  : totalPlannedDispatches > 1
                    ? `Send (×${totalPlannedDispatches})`
                    : 'Send'}
              </button>
            </div>
          </div>
        </form>
      </section>
    </div>
  );
}
