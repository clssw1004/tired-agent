/**
 * LogsPage — browse manager + agent logs from the SPA.
 *
 * Filter by source (manager / agent), level, date, keyword, or errors-only.
 * Auto-refreshes every 10 s by polling `since=<maxSeenTime>` and prepending
 * new entries; "Load older" paginates with `offset`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../store/AuthContext';
import { fetchLogs, type LogEntry, type LogSource } from '../api/logs';
import { useToast } from '../components/Toast';

const LEVELS = ['all', 'trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
const POLL_MS = 10_000;
const PAGE_SIZE = 200;

function badgeClass(level: number): string {
  if (level >= 50) return 'badge-err';
  if (level >= 40) return 'badge-warn';
  if (level >= 30) return 'badge-ok';
  return 'badge-dim';
}

function todayLocal(): string {
  const d = new Date();
  const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function entryTimeLabel(e: LogEntry): string {
  return e.timeStr ?? new Date(e.time).toLocaleString();
}

/** The log-entry context fields not shown on the summary line. */
function contextFields(e: LogEntry): [string, unknown][] {
  const shown = new Set(['time', 'timeStr', 'level', 'levelLabel', 'msg', 'svc', 'sessionId', 'agentId']);
  return Object.entries(e).filter(([k]) => !shown.has(k));
}

export function LogsPage() {
  const auth = useAuth();
  const baseUrl = auth.managerBaseUrl ?? '';
  const agents = auth.agents;

  const [source, setSource] = useState<LogSource>('manager');
  const [levelFilter, setLevelFilter] = useState<(typeof LEVELS)[number]>('all');
  const [dateFilter, setDateFilter] = useState<string>(todayLocal());
  const [q, setQ] = useState('');
  const [appliedQ, setAppliedQ] = useState('');
  const [errorsOnly, setErrorsOnly] = useState(false);

  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastMaxTimeRef = useRef<number>(0);
  const busyRef = useRef(false);
  const toast = useToast();

  const levelParam = errorsOnly ? 'warn' : levelFilter === 'all' ? undefined : levelFilter;

  const filterKey = useMemo(
    () => `${baseUrl}|${source === 'manager' ? 'manager' : source.agentId}|${dateFilter}|${levelParam ?? ''}|${appliedQ}`,
    [baseUrl, source, dateFilter, levelParam, appliedQ],
  );

  // ── Full reload (new filters) ───────────────────────────────────────────
  const loadFull = useCallback(async () => {
    if (!baseUrl) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setLoading(true);
    try {
      const page = await fetchLogs({
        baseUrl,
        source,
        date: dateFilter,
        level: levelParam,
        q: appliedQ || undefined,
        limit: PAGE_SIZE,
        offset: 0,
      });
      setEntries(page.entries);
      setNextOffset(page.nextOffset);
      setTruncated(!!page.truncated);
      lastMaxTimeRef.current = page.entries.length
        ? Math.max(...page.entries.map((e) => e.time))
        : 0;
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  }, [baseUrl, source, dateFilter, levelParam, appliedQ]);

  // ── Incremental poll (new entries only) ─────────────────────────────────
  const poll = useCallback(async () => {
    if (!baseUrl) return;
    if (busyRef.current) return;
    if (lastMaxTimeRef.current === 0) return;
    busyRef.current = true;
    try {
      const page = await fetchLogs({
        baseUrl,
        source,
        date: dateFilter,
        level: levelParam,
        q: appliedQ || undefined,
        since: lastMaxTimeRef.current + 1,
        limit: PAGE_SIZE,
      });
      if (page.entries.length > 0) {
        setEntries((prev) => [...page.entries, ...prev]);
        lastMaxTimeRef.current = Math.max(lastMaxTimeRef.current, ...page.entries.map((e) => e.time));
      }
    } catch {
      // silent — the next poll retries
    } finally {
      busyRef.current = false;
    }
  }, [baseUrl, source, dateFilter, levelParam, appliedQ]);

  // ── Load older entries ──────────────────────────────────────────────────
  const loadOlder = useCallback(async () => {
    if (!baseUrl || busyRef.current) return;
    busyRef.current = true;
    setLoading(true);
    try {
      const page = await fetchLogs({
        baseUrl,
        source,
        date: dateFilter,
        level: levelParam,
        q: appliedQ || undefined,
        offset: entries.length,
        limit: PAGE_SIZE,
      });
      setEntries((prev) => [...prev, ...page.entries]);
      setNextOffset(page.nextOffset);
      setTruncated((t) => t || !!page.truncated);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  }, [baseUrl, source, dateFilter, levelParam, appliedQ, entries.length]);

  // Full load whenever the filter key changes.
  useEffect(() => {
    void loadFull();
  }, [loadFull, filterKey]);

  // 10 s poll.
  useEffect(() => {
    const t = setInterval(() => void poll(), POLL_MS);
    return () => clearInterval(t);
  }, [poll]);

  const badge = errorsOnly ? 'badge-warn' : levelFilter === 'all' ? 'badge-dim' : 'badge-ok';

  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-header">
          <div>
            <div className="page-title">Logs</div>
            <div className="page-subtitle">
              {source === 'manager' ? 'Manager' : agents.find((a) => a.id === source.agentId)?.name ?? 'Agent'} ·{' '}
              {dateFilter} · {entries.length} line{entries.length === 1 ? '' : 's'}
            </div>
          </div>
          <div className="toolbar">
            <button
              onClick={() => { void loadFull(); }}
              disabled={loading}
            >
              {loading ? 'Loading…' : '⟳ Refresh'}
            </button>
          </div>
        </div>

        {error && (
          <div className="error-banner">
            <span>{error}</span>
            <button onClick={() => setError(null)}>✕</button>
          </div>
        )}

        <div className="toolbar log-filterbar" style={{ marginBottom: 16, gap: 6 }}>
          <select
            className="form-input"
            value={source === 'manager' ? 'manager' : source.agentId}
            onChange={(e) => setSource(e.target.value === 'manager' ? 'manager' : { agentId: e.target.value })}
          >
            <option value="manager">Manager</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>

          <select
            className="form-input"
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value as (typeof LEVELS)[number])}
          >
            {LEVELS.map((l) => (
              <option key={l} value={l}>{l}</option>
            ))}
          </select>

          <input
            className="form-input"
            type="date"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value || todayLocal())}
          />

          <input
            className="form-input log-search"
            placeholder="Search…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') setAppliedQ(q.trim()); }}
          />

          <button
            className={'filter-pill' + (errorsOnly ? ' is-active' : '')}
            style={{ background: 'transparent' }}
            onClick={() => setErrorsOnly((v) => !v)}
          >
            ⚠ Errors only
          </button>

          <button className="btn-cancel" onClick={() => { setAppliedQ(q.trim()); }}>
            Apply
          </button>
        </div>

        {truncated && (
          <div className="error-banner" style={{ background: '#1a1a2a', borderColor: '#2a2a4a', color: '#b0b0ff' }}>
            <span>This day's log file is large — the earliest entries were truncated.</span>
            <button onClick={() => setTruncated(false)}>✕</button>
          </div>
        )}

        {entries.length === 0 && !loading && !error && (
          <div className="empty">
            <div className="empty-icon">📋</div>
            <div className="empty-text">No log entries</div>
            <div className="empty-hint">Try a different date, level, or keyword.</div>
          </div>
        )}

        <div className="log-list">
          {entries.map((e, i) => (
            <details key={`${e.time}-${i}`} className="log-entry">
              <summary className="log-summary">
                <span className={`log-badge badge ${badgeClass(e.level)}`}>{e.levelLabel}</span>
                <span className="log-time">{entryTimeLabel(e)}</span>
                {e.sessionId && <span className="log-tag">session:{e.sessionId.slice(0, 8)}</span>}
                {e.agentId && <span className="log-tag">agent:{e.agentId.slice(0, 8)}</span>}
                <span className="log-msg">{e.msg ?? ''}</span>
              </summary>
              {contextFields(e).length > 0 && (
                <div className="log-context">
                  {contextFields(e).map(([k, v]) => (
                    <div key={k} className="log-context-row">
                      <span className="log-context-key">{k}</span>
                      <span className="log-context-val">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>
                    </div>
                  ))}
                </div>
              )}
            </details>
          ))}
        </div>

        {nextOffset !== null && (
          <div className="toolbar" style={{ justifyContent: 'center', marginTop: 16 }}>
            <button className="btn-cancel" onClick={() => void loadOlder()} disabled={loading}>
              Load older
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
