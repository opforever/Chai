import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  RotateCcw,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { ActivityLogEntry, ActivityLogLevel } from '../core/types';
import { apiFetch } from '../lib/apiClient';

const GATEWAY_URL_STORAGE_KEY = 'harborcord_gateway_url';

interface GatewayProbeStatus {
  ok?: boolean;
  connected?: boolean;
  botTag?: string | null;
  botUserId?: string | null;
  relayUrlConfigured?: boolean;
  relayHost?: string | null;
  missingSecrets?: string[];
  seq?: number | null;
  eventsForwarded?: number;
  lastError?: string | null;
  lastHint?: string | null;
  lastRelayError?: string | null;
  hasSession?: boolean;
  lastEventAt?: string | null;
  lastCloseCode?: number | null;
  lastCloseAt?: string | null;
}

type LogFilter = 'all' | 'error' | 'warn';

function formatTimestamp(iso: string): string {
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

const LEVEL_STYLES: Record<ActivityLogLevel, string> = {
  error: 'bg-red-950/70 text-red-300 border-red-800/70',
  warn: 'bg-amber-950/70 text-amber-300 border-amber-800/70',
  info: 'bg-emerald-950/60 text-emerald-300 border-emerald-800/60',
};

export function LogsGatewayView() {
  const [gatewayUrl, setGatewayUrl] = useState(() => {
    try {
      return localStorage.getItem(GATEWAY_URL_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [probing, setProbing] = useState<'status' | 'reconnect' | null>(null);
  const [probeResult, setProbeResult] = useState<{
    probedUrl: string;
    status: GatewayProbeStatus;
  } | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  const [logs, setLogs] = useState<ActivityLogEntry[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [clearingLogs, setClearingLogs] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [filter, setFilter] = useState<LogFilter>('all');
  const [storageMode, setStorageMode] = useState<string | null>(null);

  const loadLogs = useCallback(async () => {
    setLoadingLogs(true);
    setLogsError(null);
    try {
      const res = await apiFetch('/api/logs?limit=80');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load logs.');
      setLogs((data.logs ?? []) as ActivityLogEntry[]);
      setStorageMode((data.storageMode ?? null) as string | null);
    } catch (err) {
      setLogsError((err as Error).message);
    } finally {
      setLoadingLogs(false);
    }
  }, []);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  const handleGatewayUrlChange = (value: string) => {
    setGatewayUrl(value);
    try {
      localStorage.setItem(GATEWAY_URL_STORAGE_KEY, value);
    } catch {
      // Ignore storage failures in restricted contexts
    }
  };

  const handleProbe = async (action: 'status' | 'reconnect') => {
    setProbing(action);
    setProbeError(null);
    try {
      const res = await apiFetch('/api/discord/gateway-probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gatewayUrl: gatewayUrl.trim() || undefined,
          action,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Gateway check failed.');
      }
      setProbeResult({
        probedUrl: String(data.probedUrl || ''),
        status: (data.status || {}) as GatewayProbeStatus,
      });
      void loadLogs();
    } catch (err) {
      setProbeError((err as Error).message);
      void loadLogs();
    } finally {
      setProbing(null);
    }
  };

  const handleClearLogs = async () => {
    setClearingLogs(true);
    setLogsError(null);
    try {
      const res = await apiFetch('/api/logs', { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to clear logs.');
      setLogs([]);
    } catch (err) {
      setLogsError((err as Error).message);
    } finally {
      setClearingLogs(false);
    }
  };

  const filteredLogs = logs.filter((entry) => {
    if (filter === 'all') return true;
    return entry.level === filter;
  });

  const errorCount = logs.filter((l) => l.level === 'error').length;
  const warnCount = logs.filter((l) => l.level === 'warn').length;
  const gwStatus = probeResult?.status;

  return (
    <div className="space-y-6">
      {/* Live Cloudflare Gateway Diagnostics */}
      <section className="rounded-xl bg-slate-900 border border-slate-800 p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Wifi className="w-4 h-4 text-indigo-400 shrink-0" />
            <div>
              <h2 className="text-base font-display font-semibold text-slate-100">
                Cloudflare Gateway Live Check
              </h2>
              <p className="text-xs text-slate-400">
                Inspect your Worker&apos;s Discord WebSocket connection and relay health, or force a fresh reconnect.
              </p>
            </div>
          </div>

          {gwStatus && (
            <div
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg border text-xs font-medium self-start ${
                gwStatus.connected
                  ? 'bg-emerald-950/60 border-emerald-800/70 text-emerald-300'
                  : 'bg-red-950/60 border-red-800/70 text-red-300'
              }`}
            >
              {gwStatus.connected ? (
                <CheckCircle2 className="w-3.5 h-3.5" />
              ) : (
                <WifiOff className="w-3.5 h-3.5" />
              )}
              <span>
                {gwStatus.connected
                  ? `Connected (${gwStatus.botTag || 'Online'})`
                  : 'Disconnected'}
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
          <input
            type="url"
            value={gatewayUrl}
            onChange={(e) => handleGatewayUrlChange(e.target.value)}
            placeholder="https://harborcord-gateway.hussainnaveed1230.workers.dev"
            aria-label="Cloudflare Gateway Worker URL"
            className="flex-1 px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleProbe('status')}
              disabled={probing !== null}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium text-white transition-colors whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${probing === 'status' ? 'animate-spin' : ''}`} />
              {probing === 'status' ? 'Checking...' : 'Check Status'}
            </button>
            <button
              type="button"
              onClick={() => void handleProbe('reconnect')}
              disabled={probing !== null}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap"
            >
              <RotateCcw className={`w-3.5 h-3.5 ${probing === 'reconnect' ? 'animate-spin' : ''}`} />
              {probing === 'reconnect' ? 'Reconnecting...' : 'Force Reconnect'}
            </button>
          </div>
        </div>

        {probeError && (
          <div
            role="alert"
            className="px-3.5 py-2.5 rounded-lg bg-red-950/60 border border-red-800/70 text-xs text-red-200 font-mono break-all"
          >
            {probeError}
          </div>
        )}

        {gwStatus && (
          <div className="space-y-3 pt-1">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-3">
                <div className="text-[11px] text-slate-400">Events Forwarded</div>
                <div className="text-sm font-mono font-semibold text-slate-100 mt-0.5">
                  {gwStatus.eventsForwarded ?? 0}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-3">
                <div className="text-[11px] text-slate-400">Gateway Seq / Session</div>
                <div className="text-sm font-mono font-semibold text-slate-100 mt-0.5">
                  {gwStatus.seq ?? 'null'} · {gwStatus.hasSession ? 'Session' : 'None'}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-3">
                <div className="text-[11px] text-slate-400">Last Event</div>
                <div className="text-xs font-mono text-slate-200 mt-1 truncate">
                  {gwStatus.lastEventAt ? formatTimestamp(gwStatus.lastEventAt) : 'None recorded'}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-3">
                <div className="text-[11px] text-slate-400">Relay Target</div>
                <div className="text-xs font-mono text-slate-200 mt-1 truncate">
                  {gwStatus.relayHost || 'Missing VERCEL_RELAY_URL'}
                </div>
              </div>
            </div>

            {(gwStatus.lastError ||
              gwStatus.lastHint ||
              gwStatus.lastRelayError ||
              (gwStatus.missingSecrets && gwStatus.missingSecrets.length > 0)) && (
              <div className="rounded-lg bg-amber-950/40 border border-amber-800/60 p-3.5 space-y-1.5 text-xs">
                <div className="flex items-center gap-1.5 font-medium text-amber-300">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Gateway Warnings / Errors</span>
                </div>
                {gwStatus.missingSecrets && gwStatus.missingSecrets.length > 0 && (
                  <p className="font-mono text-red-300">
                    Missing secrets: {gwStatus.missingSecrets.join(', ')}
                  </p>
                )}
                {gwStatus.lastError && (
                  <p className="font-mono text-amber-200">
                    WebSocket error: {gwStatus.lastError}
                    {gwStatus.lastCloseCode ? ` (code ${gwStatus.lastCloseCode})` : ''}
                  </p>
                )}
                {gwStatus.lastHint && (
                  <p className="text-amber-100">Hint: {gwStatus.lastHint}</p>
                )}
                {gwStatus.lastRelayError && (
                  <p className="font-mono text-red-300">Relay error: {gwStatus.lastRelayError}</p>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Discord & TokenHarbor Activity Logs */}
      <section className="rounded-xl bg-slate-900 border border-slate-800 p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Activity className="w-4 h-4 text-indigo-400 shrink-0" />
            <div>
              <h2 className="text-base font-display font-semibold text-slate-100">
                Discord &amp; TokenHarbor Activity Logs
              </h2>
              <p className="text-xs text-slate-400">
                Recent bot replies, skipped mentions, relay failures, and LLM errors
                {storageMode ? ` (${storageMode === 'supabase' ? 'Supabase' : 'Local'} store)` : ''}.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg bg-slate-950 border border-slate-800 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setFilter('all')}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  filter === 'all'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                All ({logs.length})
              </button>
              <button
                type="button"
                onClick={() => setFilter('error')}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  filter === 'error'
                    ? 'bg-red-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Errors ({errorCount})
              </button>
              <button
                type="button"
                onClick={() => setFilter('warn')}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  filter === 'warn'
                    ? 'bg-amber-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Warnings ({warnCount})
              </button>
            </div>

            <button
              type="button"
              onClick={() => void loadLogs()}
              disabled={loadingLogs}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-medium text-slate-200 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingLogs ? 'animate-spin' : ''}`} />
              Refresh
            </button>

            <button
              type="button"
              onClick={() => void handleClearLogs()}
              disabled={clearingLogs || logs.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-red-950/70 hover:text-red-200 disabled:opacity-40 text-xs font-medium text-slate-300 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear
            </button>
          </div>
        </div>

        {logsError && (
          <div
            role="alert"
            className="px-3.5 py-2.5 rounded-lg bg-red-950/60 border border-red-800/70 text-xs text-red-200"
          >
            {logsError}
          </div>
        )}

        {filteredLogs.length === 0 ? (
          <div className="rounded-lg bg-slate-950 border border-slate-800/80 px-4 py-8 text-center space-y-1.5">
            <div className="text-sm font-medium text-slate-300">
              {loadingLogs ? 'Loading logs...' : 'No matching activity logs yet'}
            </div>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              Every Discord @mention, reply, TokenHarbor timeout/error, webhook failure, and gateway
              probe will appear here automatically.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5 max-h-[540px] overflow-y-auto pr-1">
            {filteredLogs.map((entry) => (
              <article
                key={entry.id}
                className="rounded-lg bg-slate-950 border border-slate-800/90 p-3.5 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span
                      className={`px-2 py-0.5 rounded border text-[10px] font-mono uppercase tracking-wide ${LEVEL_STYLES[entry.level]}`}
                    >
                      {entry.level}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-[10px] font-mono text-slate-300 uppercase">
                      {entry.source}
                    </span>
                    {entry.character_name && (
                      <span className="text-xs font-medium text-indigo-300">
                        {entry.character_name}
                      </span>
                    )}
                    <h3 className="text-xs font-semibold text-slate-100 truncate">
                      {entry.title}
                    </h3>
                  </div>

                  <div className="flex items-center gap-2.5 text-[11px] font-mono text-slate-500 shrink-0">
                    {entry.channel_id && <span>#{entry.channel_id.slice(-6)}</span>}
                    {entry.latency_ms !== null && <span>{entry.latency_ms}ms</span>}
                    <span>{formatTimestamp(entry.created_at)}</span>
                  </div>
                </div>

                {entry.detail && (
                  <p className="text-xs font-mono text-slate-300 whitespace-pre-wrap break-words leading-relaxed">
                    {entry.detail}
                  </p>
                )}
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
