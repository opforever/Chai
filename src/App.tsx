import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Bot,
  LogOut,
  Menu,
  MessageSquare,
  Plus,
  Send,
  Server,
  Settings,
  Swords,
  Users,
  X,
} from 'lucide-react';
import type { AppSettings, Character } from './core/types';
import { AuthGate } from './components/AuthGate';
import { CharacterInspectModal } from './components/CharacterInspectModal';
import { CharactersView } from './components/CharactersView';
import {
  CharacterWizardModal,
  type DiscordGuildOption,
} from './components/CharacterWizardModal';
import { DebateView } from './components/DebateView';
import { DeployIntegrationsView } from './components/DeployIntegrationsView';
import { DiscordSenderView } from './components/DiscordSenderView';
import { LogsGatewayView } from './components/LogsGatewayView';
import { SettingsView } from './components/SettingsView';
import { SimulatorMemoryView } from './components/SimulatorMemoryView';
import { apiFetch, setAuthToken, setOnUnauthorized } from './lib/apiClient';

type ActiveTab =
  | 'characters'
  | 'simulator'
  | 'debate'
  | 'sender'
  | 'logs'
  | 'settings'
  | 'deploy';

export default function App() {
  const [authenticated, setAuthenticated] = useState(false);

  const [activeTab, setActiveTab] = useState<ActiveTab>('characters');
  const [characters, setCharacters] = useState<Character[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedCharacterId, setSelectedCharacterId] = useState<string | null>(null);
  const [inspectingCharacter, setInspectingCharacter] = useState<Character | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [editingCharacter, setEditingCharacter] = useState<Character | null>(null);
  const [recentSpawn, setRecentSpawn] = useState<{
    character: Character;
    greeting: string;
  } | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [discordGuilds, setDiscordGuilds] = useState<DiscordGuildOption[]>([]);
  const [defaultGuildId, setDefaultGuildId] = useState<string | null>(null);
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [envDefaultModel, setEnvDefaultModel] = useState<string>('deepseek-v4.1-flash:free');
  const [envDefaultElectronModel, setEnvDefaultElectronModel] = useState<string>(
    'deepseek-v4.1-flash-uncensored:free'
  );
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setOnUnauthorized(() => {
      setAuthenticated(false);
      setCharacters([]);
    });
    return () => setOnUnauthorized(null);
  }, []);

  const loadDiscordGuilds = useCallback(async () => {
    try {
      const res = await apiFetch('/api/discord/guilds');
      if (!res.ok) return;
      const data = await res.json();
      setDiscordGuilds((data.guilds ?? []) as DiscordGuildOption[]);
      setDefaultGuildId((data.defaultGuildId ?? null) as string | null);
    } catch {
      // Non-fatal if Discord bot is not yet configured
    }
  }, []);

  const loadCharacters = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch('/api/characters');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load characters.');
      const list = (data.characters ?? []) as Character[];
      setCharacters(list);

      const urlParams = new URLSearchParams(window.location.search);
      const requestedId = urlParams.get('character');
      if (requestedId) {
        const matched = list.find((c) => c.id === requestedId);
        if (matched) {
          setSelectedCharacterId(matched.id);
          setEditingCharacter(matched);
          setWizardOpen(true);
        }
      } else if (list.length > 0 && !selectedCharacterId) {
        setSelectedCharacterId(list[0].id);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [selectedCharacterId]);

  const loadSettings = useCallback(async () => {
    try {
      const res = await apiFetch('/api/settings');
      if (!res.ok) return;
      const data = await res.json();
      if (data.settings) setAppSettings(data.settings as AppSettings);
      if (data.envDefaults?.tokenHarborModel) {
        setEnvDefaultModel(String(data.envDefaults.tokenHarborModel));
      }
      if (data.envDefaults?.electronHubModel) {
        setEnvDefaultElectronModel(String(data.envDefaults.electronHubModel));
      }
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    if (authenticated) {
      void loadCharacters();
      void loadDiscordGuilds();
      void loadSettings();
    }
  }, [authenticated, loadCharacters, loadDiscordGuilds, loadSettings]);

  const handleAuthenticated = (token: string) => {
    setAuthToken(token);
    setAuthenticated(true);
  };

  const handleSignOut = () => {
    setAuthToken(null);
    setAuthenticated(false);
    setCharacters([]);
  };

  const handleOpenCreate = () => {
    setEditingCharacter(null);
    setWizardOpen(true);
  };

  const handleOpenEdit = (char: Character) => {
    setEditingCharacter(char);
    setWizardOpen(true);
  };

  const handleDeleteCharacter = async (char: Character) => {
    const res = await apiFetch(`/api/characters/${char.id}`, { method: 'DELETE' });
    if (res.ok) {
      setCharacters((prev) => prev.filter((c) => c.id !== char.id));
      if (selectedCharacterId === char.id) {
        setSelectedCharacterId(null);
      }
    }
  };

  const handleSeedStarter = async () => {
    const res = await apiFetch('/api/characters/seed', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      const list = (data.characters ?? []) as Character[];
      setCharacters(list);
      if (list.length > 0 && !selectedCharacterId) {
        setSelectedCharacterId(list[0].id);
      }
    }
  };

  const handleCharacterSaved = (
    saved: Character,
    greeting?: string,
    warning?: string | null
  ) => {
    setCharacters((prev) => {
      const exists = prev.some((c) => c.id === saved.id);
      if (exists) {
        return prev.map((c) => (c.id === saved.id ? saved : c));
      }
      return [saved, ...prev];
    });
    setSelectedCharacterId(saved.id);
    setNotice(warning ?? null);
    if (greeting) {
      setRecentSpawn({ character: saved, greeting });
      setActiveTab('simulator');
    }
  };

  const handleSyncRole = async (char: Character) => {
    setError(null);
    setNotice(null);
    const targetGuild = char.guild_id || defaultGuildId || discordGuilds[0]?.id || null;
    const res = await apiFetch(`/api/characters/${char.id}/sync-role`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guild_id: targetGuild }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error || 'Could not sync Discord @Role.');
      return;
    }
    const updated = data.character as Character;
    setCharacters((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
    setNotice(`Mentionable @${updated.name} role is now ready in Discord.`);
  };

  const handleChatWith = (char: Character) => {
    setSelectedCharacterId(char.id);
    setActiveTab('simulator');
  };

  if (!authenticated) {
    return <AuthGate onAuthenticated={handleAuthenticated} />;
  }

  const navItems: Array<{
    id: ActiveTab;
    label: string;
    icon: typeof Users;
  }> = [
    { id: 'characters', label: 'Characters', icon: Users },
    { id: 'simulator', label: 'Simulator & Memory', icon: MessageSquare },
    { id: 'debate', label: 'Debate Arena', icon: Swords },
    { id: 'sender', label: 'Send to Discord', icon: Send },
    { id: 'logs', label: 'Logs & Gateway', icon: Activity },
    { id: 'settings', label: 'Settings', icon: Settings },
    { id: 'deploy', label: 'Vercel & Supabase', icon: Server },
  ];

  const pageTitles: Record<ActiveTab, string> = {
    characters: 'Character Studio',
    simulator: 'Simulator & Memory',
    debate: 'Debate Arena',
    sender: 'Send to Discord',
    logs: 'Logs & Live Gateway',
    settings: 'Runtime Settings',
    deploy: 'Deploy & Setup',
  };

  return (
    <div
      className={`${
        activeTab === 'sender' ? 'h-screen overflow-hidden' : 'min-h-screen'
      } bg-slate-950 text-slate-100 flex`}
    >
      {/* Mobile Sidebar Backdrop */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/60 lg:hidden"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-60 bg-slate-900 border-r border-slate-800 flex flex-col transition-transform lg:static lg:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-16 px-5 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center text-white">
              <Bot className="w-4 h-4" />
            </div>
            <span className="font-display font-bold text-base tracking-tight text-slate-100 whitespace-nowrap">
              HarborCord
            </span>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            aria-label="Close navigation menu"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 lg:hidden"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1" aria-label="Main navigation">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileNavOpen(false);
                }}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? 'bg-indigo-600/15 text-indigo-300'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/60'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-800 space-y-3">
          <div className="text-xs text-slate-400 space-y-1">
            <div className="font-medium text-slate-300">
              {appSettings?.aiProvider === 'electronhub'
                ? 'Active Engine · ElectronHub'
                : 'Active Engine · TokenHarbor'}
            </div>
            <div className="font-mono text-[11px] text-slate-500 truncate">
              {appSettings?.aiProvider === 'electronhub'
                ? appSettings.electronHubModel || envDefaultElectronModel
                : appSettings?.tokenHarborModel || envDefaultModel}
            </div>
          </div>
          <button
            type="button"
            onClick={handleSignOut}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            Lock Dashboard
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        <header className="h-16 px-6 border-b border-slate-800 flex items-center justify-between gap-4 bg-slate-950/90 sticky top-0 z-20 backdrop-blur">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 lg:hidden"
            >
              <Menu className="w-4 h-4" />
            </button>
            <h1 className="text-base sm:text-lg font-display font-semibold text-slate-100 truncate">
              {pageTitles[activeTab]}
            </h1>
          </div>

          <button
            type="button"
            onClick={handleOpenCreate}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-sm font-medium text-white transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-4 h-4" />
            New Character
          </button>
        </header>

        <main
          className={
            activeTab === 'sender'
              ? 'flex-1 min-h-0 flex flex-col w-full'
              : 'flex-1 p-6 max-w-7xl w-full mx-auto'
          }
        >
          {error && (
            <div
              role="alert"
              className={`${activeTab === 'sender' ? 'mx-4 mt-3 mb-1' : 'mb-6'} px-4 py-3 rounded-lg bg-red-950/60 border border-red-800/70 text-sm text-red-200`}
            >
              {error}
            </div>
          )}

          {notice && (
            <div
              className={`${activeTab === 'sender' ? 'mx-4 mt-3 mb-1' : 'mb-6'} px-4 py-3 rounded-lg bg-indigo-950/60 border border-indigo-700/60 text-sm text-indigo-100 flex items-center justify-between gap-3`}
            >
              <span>{notice}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="text-xs text-indigo-300 hover:text-white"
              >
                Dismiss
              </button>
            </div>
          )}

          {activeTab === 'characters' && (
            <CharactersView
              characters={characters}
              loading={loading}
              discordGuilds={discordGuilds}
              onCreateNew={handleOpenCreate}
              onSeedStarter={handleSeedStarter}
              onSyncRole={handleSyncRole}
              onInspect={setInspectingCharacter}
              onEdit={handleOpenEdit}
              onDelete={handleDeleteCharacter}
              onChatWith={handleChatWith}
            />
          )}

          {activeTab === 'simulator' && (
            <SimulatorMemoryView
              characters={characters}
              selectedCharacterId={selectedCharacterId}
              onSelectCharacter={setSelectedCharacterId}
              recentSpawn={recentSpawn}
              onEditCharacter={handleOpenEdit}
            />
          )}

          {activeTab === 'debate' && (
            <DebateView
              characters={characters}
              discordGuilds={discordGuilds}
              defaultGuildId={defaultGuildId}
              settings={appSettings}
              onOpenSettings={() => setActiveTab('settings')}
            />
          )}

          {activeTab === 'sender' && (
            <DiscordSenderView
              characters={characters}
              discordGuilds={discordGuilds}
              defaultGuildId={defaultGuildId}
              settings={appSettings}
            />
          )}

          {activeTab === 'logs' && <LogsGatewayView />}

          {activeTab === 'settings' && (
            <SettingsView
              discordGuilds={discordGuilds}
              onSettingsUpdated={(next, envDefs) => {
                setAppSettings(next);
                if (next.defaultGuildId) setDefaultGuildId(next.defaultGuildId);
                if (envDefs?.tokenHarborModel) setEnvDefaultModel(envDefs.tokenHarborModel);
                if (envDefs?.electronHubModel) {
                  setEnvDefaultElectronModel(envDefs.electronHubModel);
                }
              }}
            />
          )}

          {activeTab === 'deploy' && <DeployIntegrationsView />}
        </main>
      </div>

      <CharacterInspectModal
        character={inspectingCharacter}
        onClose={() => setInspectingCharacter(null)}
        onEdit={handleOpenEdit}
        onDelete={handleDeleteCharacter}
        onChatWith={handleChatWith}
      />

      <CharacterWizardModal
        isOpen={wizardOpen}
        editingCharacter={editingCharacter}
        discordGuilds={discordGuilds}
        defaultGuildId={defaultGuildId}
        onClose={() => setWizardOpen(false)}
        onSaved={handleCharacterSaved}
      />
    </div>
  );
}
