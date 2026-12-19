import { useEffect, useState } from 'react';
import { Check, Copy, Database, Download, Play, Terminal } from 'lucide-react';
import { apiFetch } from '../lib/apiClient';

interface HealthStatus {
  ok: boolean;
  storageMode: string;
  databaseError: string | null;
  tokenHarbor: {
    configured: boolean;
    provider?: 'tokenharbor' | 'electronhub';
    providerLabel?: string;
    apiKeyEnvName?: string;
    baseUrl: string;
    model: string;
    providers?: {
      tokenharbor: { configured: boolean };
      electronhub: { configured: boolean };
    };
  };
  discord: {
    applicationIdConfigured: boolean;
    publicKeyConfigured: boolean;
    botTokenConfigured: boolean;
    gatewayConnected: boolean;
    gatewayTag: string | null;
    gatewayError: string | null;
  };
}

export function DeployIntegrationsView() {
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [schemaSql, setSchemaSql] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [testingLlm, setTestingLlm] = useState(false);
  const [llmResult, setLlmResult] = useState<{
    ok: boolean;
    reply?: string;
    latencyMs?: number;
    error?: string;
  } | null>(null);

  const [guildId, setGuildId] = useState('');
  const [registering, setRegistering] = useState(false);
  const [registerResult, setRegisterResult] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => {});

    apiFetch('/api/schema')
      .then((r) => r.json())
      .then((d) => setSchemaSql(d.sql || ''))
      .catch(() => {});
  }, []);

  const copyText = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  };

  const handleTestTokenHarbor = async () => {
    setTestingLlm(true);
    setLlmResult(null);
    try {
      const res = await apiFetch('/api/tokenharbor/test', { method: 'POST' });
      const data = await res.json();
      setLlmResult(data);
    } catch (err) {
      setLlmResult({ ok: false, error: (err as Error).message });
    } finally {
      setTestingLlm(false);
    }
  };

  const handleRegisterCommands = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegistering(true);
    setRegisterResult(null);
    try {
      const res = await apiFetch('/api/discord/register-commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guildId: guildId.trim() || undefined }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Command registration failed.');
      setRegisterResult(
        `Registered ${data.count} command group (${data.scope} scope).`
      );
    } catch (err) {
      setRegisterResult(`Error: ${(err as Error).message}`);
    } finally {
      setRegistering(false);
    }
  };

  const handleDownloadSql = () => {
    const blob = new Blob([schemaSql], { type: 'text/sql;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'harborcord_supabase_schema.sql';
    a.click();
    URL.revokeObjectURL(url);
  };

  const originUrl =
    typeof window !== 'undefined' ? window.location.origin : 'https://your-app.vercel.app';
  const interactionsUrl = `${originUrl}/api/discord/interactions`;

  return (
    <div className="space-y-6">
      {/* Status Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-2">
          <div className="text-xs font-medium text-slate-400">
            {health?.tokenHarbor.providerLabel || 'TokenHarbor'} LLM
          </div>
          <div className="text-sm font-display font-semibold text-slate-100">
            {health?.tokenHarbor.model || 'deepseek-v4.1-flash:free'}
          </div>
          <p className="text-xs text-slate-400">
            {health?.tokenHarbor.configured
              ? `${health.tokenHarbor.apiKeyEnvName || 'TOKENHARBOR_API_KEY'} configured`
              : `Set ${health?.tokenHarbor.apiKeyEnvName || 'TOKENHARBOR_API_KEY'} in server env`}
          </p>
          <div className="pt-2">
            <button
              type="button"
              onClick={handleTestTokenHarbor}
              disabled={testingLlm}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium text-white transition-colors"
            >
              <Play className="w-3.5 h-3.5" />
              {testingLlm ? 'Testing...' : 'Test Model'}
            </button>
          </div>
          {llmResult && (
            <p
              className={`text-xs pt-1 font-mono ${
                llmResult.ok ? 'text-emerald-400' : 'text-amber-400'
              }`}
            >
              {llmResult.ok
                ? `OK (${llmResult.latencyMs}ms): "${llmResult.reply}"`
                : llmResult.error}
            </p>
          )}
        </div>

        <div className="rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-2">
          <div className="text-xs font-medium text-slate-400">Supabase Persistence</div>
          <div className="text-sm font-display font-semibold text-slate-100">
            {health?.storageMode === 'supabase'
              ? 'Supabase PostgreSQL Connected'
              : 'Local Sandbox Store Active'}
          </div>
          <p className="text-xs text-slate-400">
            {health?.storageMode === 'supabase'
              ? 'Characters, drafts, and 3-tier memory synced to Postgres.'
              : 'Add SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY for 24/7 cloud DB.'}
          </p>
          {health?.databaseError && (
            <p className="text-xs text-red-400 font-mono">{health.databaseError}</p>
          )}
        </div>

        <div className="rounded-xl bg-slate-900 border border-slate-800 p-5 space-y-2">
          <div className="text-xs font-medium text-slate-400">Discord Bot Endpoints</div>
          <div className="text-sm font-display font-semibold text-slate-100">
            {health?.discord.gatewayConnected
              ? `Gateway Online (${health.discord.gatewayTag})`
              : 'Vercel Serverless Ready'}
          </div>
          <p className="text-xs text-slate-400">
            Ed25519 Interactions:{' '}
            {health?.discord.publicKeyConfigured ? 'Key configured' : 'Needs DISCORD_PUBLIC_KEY'}
          </p>
        </div>
      </div>

      {/* Discord Interactions & Gateway Relay Guide */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="rounded-xl bg-slate-900 border border-slate-800 p-6 space-y-4">
          <div className="flex items-center gap-2">
            <Terminal className="w-4 h-4 text-indigo-400" />
            <h2 className="text-base font-display font-semibold text-slate-100">
              1. 100% Vercel Serverless Discord Setup
            </h2>
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-slate-300">
              Discord Developer Portal → Interactions Endpoint URL
            </label>
            <div className="flex items-center gap-2">
              <code className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-indigo-300 truncate">
                {interactionsUrl}
              </code>
              <button
                type="button"
                onClick={() => copyText('interactions', interactionsUrl)}
                aria-label="Copy Interactions Endpoint URL"
                className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
              >
                {copiedKey === 'interactions' ? (
                  <Check className="w-4 h-4 text-emerald-400" />
                ) : (
                  <Copy className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>

          <form onSubmit={handleRegisterCommands} className="space-y-2.5 pt-2 border-t border-slate-800">
            <label
              htmlFor="discord-guild-id"
              className="block text-xs font-medium text-slate-300"
            >
              Register Commands (<code className="text-slate-200">/talk</code>, <code className="text-slate-200">/debate</code>, <code className="text-slate-200">/halt</code>, <code className="text-slate-200">/character ...</code>, autocomplete &amp; Right-Click <code className="text-slate-200">Reply to Character</code>)
            </label>
            <div className="flex items-center gap-2">
              <input
                id="discord-guild-id"
                type="text"
                value={guildId}
                onChange={(e) => setGuildId(e.target.value)}
                placeholder="Optional Guild ID (blank = Global)"
                className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
              />
              <button
                type="submit"
                disabled={registering}
                className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium text-white whitespace-nowrap"
              >
                {registering ? 'Syncing...' : 'Sync Commands'}
              </button>
            </div>
            {registerResult && (
              <p className="text-xs font-mono text-slate-300">{registerResult}</p>
            )}
          </form>

          <div className="pt-3 border-t border-slate-800 space-y-2 text-xs text-slate-400 leading-relaxed">
            <p className="font-medium text-slate-200">
              100% Vercel Serverless + Optional Zero-VPS Gateway
            </p>
            <p>
              <code className="text-slate-300">/talk</code>,{' '}
              <code className="text-slate-300">/debate</code>,{' '}
              <code className="text-slate-300">/halt</code>,{' '}
              <code className="text-slate-300">/character create|edit|delete|summon|chat|info|memory|list</code>,
              and <strong className="text-slate-200">Apps → Reply to Character</strong> all run 100%
              on Vercel with zero external server.
            </p>
            <p className="text-[11px] text-slate-500">
              For passive plain-text <code className="text-slate-400">@Character</code> mentions &amp;
              message-reply triggers, deploy either{' '}
              <code className="text-slate-400">cloudflare-gateway/</code> (serverless Durable
              Objects, no VPS) or enable{' '}
              <strong className="text-slate-400">Message Content Intent</strong> in Discord
              Developer Portal → Bot for Render (<code className="text-slate-400">npm run gateway</code>).
            </p>
          </div>
        </section>

        {/* Supabase Schema */}
        <section className="rounded-xl bg-slate-900 border border-slate-800 p-6 space-y-4 flex flex-col">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Database className="w-4 h-4 text-indigo-400" />
              <h2 className="text-base font-display font-semibold text-slate-100">
                2. Supabase PostgreSQL Schema
              </h2>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => copyText('sql', schemaSql)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200"
              >
                {copiedKey === 'sql' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                Copy SQL
              </button>
              <button
                type="button"
                onClick={handleDownloadSql}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200"
              >
                <Download className="w-3.5 h-3.5" />
                .sql
              </button>
            </div>
          </div>

          <pre className="flex-1 max-h-72 overflow-auto p-3.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px] font-mono text-slate-300 leading-relaxed">
            {schemaSql || 'Loading supabase/schema.sql...'}
          </pre>
        </section>
      </div>
    </div>
  );
}
