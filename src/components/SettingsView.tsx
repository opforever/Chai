import { useEffect, useState } from 'react';
import {
  Bot,
  Brain,
  Check,
  Play,
  Radio,
  RotateCcw,
  Save,
  Settings,
  Swords,
} from 'lucide-react';
import { DEFAULT_APP_SETTINGS } from '../core/settings';
import type { AppSettings, LlmProvider } from '../core/types';
import { apiFetch } from '../lib/apiClient';
import type { DiscordGuildOption } from './CharacterWizardModal';

interface EnvDefaults {
  tokenHarborBaseUrl: string;
  tokenHarborModel: string;
  tokenHarborConfigured?: boolean;
  electronHubBaseUrl?: string;
  electronHubModel?: string;
  electronHubConfigured?: boolean;
  defaultGuildId: string;
  discordTestChannelId: string;
  publicAppUrl: string;
}

interface SettingsViewProps {
  discordGuilds: DiscordGuildOption[];
  onSettingsUpdated?: (settings: AppSettings, envDefaults?: EnvDefaults) => void;
}

export function SettingsView({
  discordGuilds,
  onSettingsUpdated,
}: SettingsViewProps) {
  const [form, setForm] = useState<AppSettings>({ ...DEFAULT_APP_SETTINGS });
  const [envDefaults, setEnvDefaults] = useState<EnvDefaults>({
    tokenHarborBaseUrl: 'https://tokenharbor.ai/v1',
    tokenHarborModel: 'deepseek-v4.1-flash:free',
    tokenHarborConfigured: false,
    electronHubBaseUrl: 'https://api.electronhub.ai/v1',
    electronHubModel: 'deepseek-v4.1-flash-uncensored:free',
    electronHubConfigured: false,
    defaultGuildId: '',
    discordTestChannelId: '',
    publicAppUrl: '',
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [syncingCmds, setSyncingCmds] = useState(false);
  const [testingLlm, setTestingLlm] = useState(false);
  const [llmTestResult, setLlmTestResult] = useState<{
    ok: boolean;
    providerLabel?: string;
    model?: string;
    reply?: string;
    latencyMs?: number;
    error?: string;
  } | null>(null);
  const [savedBanner, setSavedBanner] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    apiFetch('/api/settings')
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Failed to load settings.');
        if (data.settings) setForm(data.settings as AppSettings);
        if (data.envDefaults) setEnvDefaults(data.envDefaults as EnvDefaults);
        onSettingsUpdated?.(
          data.settings as AppSettings,
          data.envDefaults as EnvDefaults
        );
      })
      .catch((err) => setError((err as Error).message))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const updateField = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setSavedBanner(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedBanner(null);
    try {
      const res = await apiFetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save settings.');
      const next = data.settings as AppSettings;
      setForm(next);
      if (data.envDefaults) setEnvDefaults(data.envDefaults as EnvDefaults);
      onSettingsUpdated?.(next, data.envDefaults as EnvDefaults);
      setSavedBanner('Settings saved and applied live (no redeploy needed).');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setResetting(true);
    setError(null);
    setSavedBanner(null);
    try {
      const res = await apiFetch('/api/settings/reset', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to reset settings.');
      const next = data.settings as AppSettings;
      setForm(next);
      onSettingsUpdated?.(next, data.envDefaults as EnvDefaults);
      setSavedBanner('Settings reset to defaults.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setResetting(false);
    }
  };

  const handleSyncCommands = async () => {
    setSyncingCmds(true);
    setError(null);
    setSavedBanner(null);
    try {
      const guildId =
        form.defaultGuildId.trim() || envDefaults.defaultGuildId || undefined;
      const res = await apiFetch('/api/discord/register-commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guildId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to sync slash commands.');
      setSavedBanner(
        `Synced ${data.count} Discord command groups (${data.scope} scope) including /debate and /halt.`
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSyncingCmds(false);
    }
  };

  const handleTestProvider = async () => {
    setTestingLlm(true);
    setLlmTestResult(null);
    setError(null);
    try {
      // Save current form selection first so the test always hits the selected provider
      const saveRes = await apiFetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const saveData = await saveRes.json();
      if (!saveRes.ok) throw new Error(saveData.error || 'Failed to save provider settings.');
      const next = saveData.settings as AppSettings;
      setForm(next);
      if (saveData.envDefaults) setEnvDefaults(saveData.envDefaults as EnvDefaults);
      onSettingsUpdated?.(next, saveData.envDefaults as EnvDefaults);

      const res = await apiFetch('/api/tokenharbor/test', { method: 'POST' });
      const data = await res.json();
      setLlmTestResult(data);
    } catch (err) {
      setLlmTestResult({ ok: false, error: (err as Error).message });
    } finally {
      setTestingLlm(false);
    }
  };

  if (loading) {
    return (
      <div className="rounded-xl bg-slate-900 border border-slate-800 p-8 text-sm text-slate-400">
        Loading live configuration...
      </div>
    );
  }

  return (
    <form onSubmit={handleSave} className="space-y-6">
      {/* Header Bar */}
      <div className="rounded-xl bg-slate-900 border border-slate-800 p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Settings className="w-4 h-4 text-indigo-400" />
            <h2 className="text-base font-display font-semibold text-slate-100">
              Runtime Settings
            </h2>
          </div>
          <p className="text-xs text-slate-400">
            Changes persist to your database and take effect immediately across Discord &amp; Web Studio without redeploying.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleSyncCommands}
            disabled={syncingCmds || saving}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-medium text-slate-200 transition-colors"
          >
            <Radio className="w-3.5 h-3.5 text-indigo-400" />
            {syncingCmds ? 'Syncing...' : 'Sync /debate & /halt'}
          </button>

          <button
            type="button"
            onClick={handleReset}
            disabled={resetting || saving}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-medium text-slate-300 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            {resetting ? 'Resetting...' : 'Reset Defaults'}
          </button>

          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white transition-colors"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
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

      {savedBanner && (
        <div className="px-4 py-3 rounded-lg bg-emerald-950/50 border border-emerald-800/60 text-sm text-emerald-200 flex items-center gap-2">
          <Check className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{savedBanner}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* 1. Debate Arena Rules */}
        <section className="rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-4">
          <div className="flex items-center gap-2 pb-3 border-b border-slate-800">
            <Swords className="w-4 h-4 text-indigo-400" />
            <h3 className="text-sm font-display font-semibold text-slate-100">
              Debate Arena &amp; /halt Controls
            </h3>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="set-debate-max-rounds"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Max Allowed Rounds
              </label>
              <input
                id="set-debate-max-rounds"
                type="number"
                min={1}
                max={10000}
                value={form.debateMaxRounds}
                onChange={(e) =>
                  updateField('debateMaxRounds', Math.max(1, Number(e.target.value) || 1))
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Upper cap for <code className="text-slate-400">/debate</code> and Debate Arena (1–10,000).
              </p>
            </div>

            <div>
              <label
                htmlFor="set-debate-default-rounds"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Default Debate Rounds
              </label>
              <input
                id="set-debate-default-rounds"
                type="number"
                min={1}
                max={form.debateMaxRounds}
                value={form.debateDefaultRounds}
                onChange={(e) =>
                  updateField('debateDefaultRounds', Math.max(1, Number(e.target.value) || 1))
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Used when <code className="text-slate-400">rounds</code> is omitted in Discord.
              </p>
            </div>

            <div>
              <label
                htmlFor="set-debate-min-words"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Min Words per Turn
              </label>
              <input
                id="set-debate-min-words"
                type="number"
                min={15}
                max={500}
                value={form.debateMinTurnWords}
                onChange={(e) =>
                  updateField('debateMinTurnWords', Math.max(15, Number(e.target.value) || 55))
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Floor so concise characters still deliver a full point.
              </p>
            </div>

            <div>
              <label
                htmlFor="set-debate-delay-ms"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Discord Turn Delay (ms)
              </label>
              <input
                id="set-debate-delay-ms"
                type="number"
                min={0}
                max={30000}
                step={100}
                value={form.debateDelayMs}
                onChange={(e) =>
                  updateField('debateDelayMs', Math.max(0, Number(e.target.value) || 0))
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Pause between Discord turns (checked live for <code className="text-slate-400">/halt</code>).
              </p>
            </div>
          </div>
        </section>

        {/* 2. AI Engine & Generation */}
        <section className="rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-4">
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <Bot className="w-4 h-4 text-indigo-400" />
              <h3 className="text-sm font-display font-semibold text-slate-100">
                AI Engine &amp; Provider
              </h3>
            </div>
            <button
              type="button"
              onClick={handleTestProvider}
              disabled={testingLlm || saving}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-medium text-slate-200 transition-colors"
            >
              <Play className="w-3 h-3 text-indigo-400" />
              {testingLlm ? 'Testing...' : 'Save & Test'}
            </button>
          </div>

          <div className="space-y-2">
            <span className="block text-xs font-medium text-slate-300">
              Active API Provider
            </span>
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Active API Provider">
              {(
                [
                  {
                    id: 'tokenharbor' as LlmProvider,
                    label: 'TokenHarbor',
                    envKey: 'TOKENHARBOR_API_KEY',
                    configured: Boolean(envDefaults.tokenHarborConfigured),
                    defaultModel: envDefaults.tokenHarborModel || 'deepseek-v4.1-flash:free',
                  },
                  {
                    id: 'electronhub' as LlmProvider,
                    label: 'ElectronHub',
                    envKey: 'ELECTRONHUB_API_KEY',
                    configured: Boolean(envDefaults.electronHubConfigured),
                    defaultModel:
                      envDefaults.electronHubModel || 'deepseek-v4.1-flash-uncensored:free',
                  },
                ] as const
              ).map((option) => {
                const selected = form.aiProvider === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      updateField('aiProvider', option.id);
                      setLlmTestResult(null);
                    }}
                    className={`p-3 rounded-lg border text-left transition-colors ${
                      selected
                        ? 'bg-indigo-600/15 border-indigo-500 text-slate-100'
                        : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">{option.label}</span>
                      <span
                        className={`text-[10px] font-mono ${
                          option.configured ? 'text-emerald-400' : 'text-amber-400'
                        }`}
                      >
                        {option.configured ? 'Key ready' : 'Missing env'}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-slate-500 mt-1 truncate">
                      {option.defaultModel}
                    </div>
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-slate-500">
              API keys are read server-side from Vercel env (<code className="text-slate-400">TOKENHARBOR_API_KEY</code> or{' '}
              <code className="text-slate-400">ELECTRONHUB_API_KEY</code>).
            </p>
            {llmTestResult && (
              <p
                className={`text-xs font-mono px-3 py-2 rounded-lg border ${
                  llmTestResult.ok
                    ? 'bg-emerald-950/40 border-emerald-800/60 text-emerald-300'
                    : 'bg-amber-950/40 border-amber-800/60 text-amber-300'
                }`}
              >
                {llmTestResult.ok
                  ? `${llmTestResult.providerLabel || 'OK'} · ${llmTestResult.model || ''} (${llmTestResult.latencyMs}ms): "${llmTestResult.reply}"`
                  : llmTestResult.error}
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-slate-800">
            {form.aiProvider === 'electronhub' ? (
              <>
                <div className="sm:col-span-2">
                  <label
                    htmlFor="set-eh-model"
                    className="block text-xs font-medium text-slate-300 mb-1"
                  >
                    ElectronHub Model Override (leave blank for default)
                  </label>
                  <input
                    id="set-eh-model"
                    type="text"
                    value={form.electronHubModel}
                    onChange={(e) => updateField('electronHubModel', e.target.value)}
                    placeholder={
                      envDefaults.electronHubModel || 'deepseek-v4.1-flash-uncensored:free'
                    }
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label
                    htmlFor="set-eh-baseurl"
                    className="block text-xs font-medium text-slate-300 mb-1"
                  >
                    ElectronHub Base URL Override
                  </label>
                  <input
                    id="set-eh-baseurl"
                    type="url"
                    value={form.electronHubBaseUrl}
                    onChange={(e) => updateField('electronHubBaseUrl', e.target.value)}
                    placeholder={envDefaults.electronHubBaseUrl || 'https://api.electronhub.ai/v1'}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </>
            ) : (
              <>
                <div className="sm:col-span-2">
                  <label
                    htmlFor="set-th-model"
                    className="block text-xs font-medium text-slate-300 mb-1"
                  >
                    TokenHarbor Model Override (leave blank for env default)
                  </label>
                  <input
                    id="set-th-model"
                    type="text"
                    value={form.tokenHarborModel}
                    onChange={(e) => updateField('tokenHarborModel', e.target.value)}
                    placeholder={envDefaults.tokenHarborModel || 'deepseek-v4.1-flash:free'}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label
                    htmlFor="set-th-baseurl"
                    className="block text-xs font-medium text-slate-300 mb-1"
                  >
                    TokenHarbor Base URL Override
                  </label>
                  <input
                    id="set-th-baseurl"
                    type="url"
                    value={form.tokenHarborBaseUrl}
                    onChange={(e) => updateField('tokenHarborBaseUrl', e.target.value)}
                    placeholder={envDefaults.tokenHarborBaseUrl || 'https://tokenharbor.ai/v1'}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </>
            )}

            <div>
              <label
                htmlFor="set-ai-temp"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Temperature (0.0 – 2.0)
              </label>
              <input
                id="set-ai-temp"
                type="number"
                min={0}
                max={2}
                step={0.05}
                value={form.aiTemperature}
                onChange={(e) =>
                  updateField('aiTemperature', Number(e.target.value) || 0)
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label
                htmlFor="set-ai-timeout"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                LLM Timeout (ms)
              </label>
              <input
                id="set-ai-timeout"
                type="number"
                min={3000}
                max={60000}
                step={500}
                value={form.aiTimeoutMs}
                onChange={(e) =>
                  updateField('aiTimeoutMs', Math.max(3000, Number(e.target.value) || 15000))
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>
        </section>

        {/* 3. Working Memory & Token Ceilings */}
        <section className="rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-4">
          <div className="flex items-center gap-2 pb-3 border-b border-slate-800">
            <Brain className="w-4 h-4 text-indigo-400" />
            <h3 className="text-sm font-display font-semibold text-slate-100">
              Bounded Working Memory
            </h3>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="set-mem-msgs"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Max Working Messages
              </label>
              <input
                id="set-mem-msgs"
                type="number"
                min={4}
                max={500}
                value={form.memoryMaxWorkingMessages}
                onChange={(e) =>
                  updateField('memoryMaxWorkingMessages', Number(e.target.value) || 36)
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label
                htmlFor="set-mem-wtok"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Max Working Tokens
              </label>
              <input
                id="set-mem-wtok"
                type="number"
                min={400}
                max={128000}
                step={100}
                value={form.memoryMaxWorkingTokens}
                onChange={(e) =>
                  updateField('memoryMaxWorkingTokens', Number(e.target.value) || 9000)
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label
                htmlFor="set-mem-sumtok"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Rolling Summary Token Cap
              </label>
              <input
                id="set-mem-sumtok"
                type="number"
                min={150}
                max={32000}
                step={50}
                value={form.memoryMaxSummaryTokens}
                onChange={(e) =>
                  updateField('memoryMaxSummaryTokens', Number(e.target.value) || 1800)
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label
                htmlFor="set-mem-total"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Total Prompt Token Ceiling
              </label>
              <input
                id="set-mem-total"
                type="number"
                min={1200}
                max={200000}
                step={500}
                value={form.memoryMaxTotalInputTokens}
                onChange={(e) =>
                  updateField('memoryMaxTotalInputTokens', Number(e.target.value) || 64000)
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label
                htmlFor="set-mem-stored-facts"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Max Stored Facts / Scope
              </label>
              <input
                id="set-mem-stored-facts"
                type="number"
                min={5}
                max={1000}
                value={form.memoryMaxStoredFacts}
                onChange={(e) =>
                  updateField('memoryMaxStoredFacts', Number(e.target.value) || 120)
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label
                htmlFor="set-mem-inj-facts"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Max Injected Facts / Turn
              </label>
              <input
                id="set-mem-inj-facts"
                type="number"
                min={0}
                max={form.memoryMaxStoredFacts}
                value={form.memoryMaxInjectedFacts}
                onChange={(e) =>
                  updateField('memoryMaxInjectedFacts', Number(e.target.value) || 20)
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label
                htmlFor="set-mem-fact-tok"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Max Facts Token Budget
              </label>
              <input
                id="set-mem-fact-tok"
                type="number"
                min={100}
                max={16000}
                step={50}
                value={form.memoryMaxFactsTokens}
                onChange={(e) =>
                  updateField('memoryMaxFactsTokens', Number(e.target.value) || 1200)
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label
                htmlFor="set-mem-thresh"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Consolidation Threshold
              </label>
              <input
                id="set-mem-thresh"
                type="number"
                min={1}
                max={100}
                value={form.memoryConsolidationThreshold}
                onChange={(e) =>
                  updateField('memoryConsolidationThreshold', Number(e.target.value) || 6)
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>
        </section>

        {/* 4. Discord & App Routing */}
        <section className="rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-4">
          <div className="flex items-center gap-2 pb-3 border-b border-slate-800">
            <Radio className="w-4 h-4 text-indigo-400" />
            <h3 className="text-sm font-display font-semibold text-slate-100">
              Discord Behavior &amp; Routing
            </h3>
          </div>

          <div className="space-y-4">
            <div>
              <label
                htmlFor="set-default-guild"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Default Discord Server ID
              </label>
              {discordGuilds.length > 0 ? (
                <select
                  id="set-default-guild"
                  value={form.defaultGuildId}
                  onChange={(e) => updateField('defaultGuildId', e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
                >
                  <option value="">
                    Use env default ({envDefaults.defaultGuildId || 'auto-detect'})
                  </option>
                  {discordGuilds.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name} ({g.id})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="set-default-guild"
                  type="text"
                  value={form.defaultGuildId}
                  onChange={(e) => updateField('defaultGuildId', e.target.value)}
                  placeholder={envDefaults.defaultGuildId || 'Optional Guild ID'}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                />
              )}
            </div>

            <div>
              <label
                htmlFor="set-test-channel"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Preferred Discord Test / Broadcast Channel ID
              </label>
              <input
                id="set-test-channel"
                type="text"
                value={form.discordTestChannelId}
                onChange={(e) => updateField('discordTestChannelId', e.target.value)}
                placeholder={
                  envDefaults.discordTestChannelId
                    ? `Env configured (${envDefaults.discordTestChannelId})`
                    : 'Optional Discord Channel ID'
                }
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label
                htmlFor="set-public-url"
                className="block text-xs font-medium text-slate-300 mb-1"
              >
                Public App URL Override (for avatar URLs &amp; setup links)
              </label>
              <input
                id="set-public-url"
                type="url"
                value={form.publicAppUrl}
                onChange={(e) => updateField('publicAppUrl', e.target.value)}
                placeholder={envDefaults.publicAppUrl || 'https://your-app.vercel.app'}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="pt-2 space-y-3 border-t border-slate-800">
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.allowPlainMentionInDiscord}
                  onChange={(e) =>
                    updateField('allowPlainMentionInDiscord', e.target.checked)
                  }
                  className="mt-0.5 rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-indigo-500"
                />
                <span>
                  <span className="block text-xs font-medium text-slate-200">
                    Allow plain <code className="text-indigo-300">@CharacterName</code> mentions
                  </span>
                  <span className="block text-[11px] text-slate-500">
                    When off, characters only reply to native Discord @Role mentions or direct message replies.
                  </span>
                </span>
              </label>

              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.quoteSlashTalkPrompt}
                  onChange={(e) =>
                    updateField('quoteSlashTalkPrompt', e.target.checked)
                  }
                  className="mt-0.5 rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-indigo-500"
                />
                <span>
                  <span className="block text-xs font-medium text-slate-200">
                    Quote user prompt above <code className="text-indigo-300">/talk</code> replies
                  </span>
                  <span className="block text-[11px] text-slate-500">
                    Shows the prompt snippet above the character&apos;s webhook message for channel clarity.
                  </span>
                </span>
              </label>
            </div>
          </div>
        </section>
      </div>
    </form>
  );
}
