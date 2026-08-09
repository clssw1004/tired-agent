/**
 * Log viewer API client.
 *
 * Talks to the Manager's log endpoints with the session token:
 *   - manager logs  → GET /api/v1/manager/logs
 *   - agent logs    → GET /api/v1/agents/:aid/logs  (proxied server-side)
 *
 * The agent token never reaches the browser — the manager proxies with it.
 */

import { ensureFreshSession, getManagerSessionToken } from '../store/AuthContext';

export interface LogEntry {
  time: number;
  level: number;
  levelLabel: string;
  timeStr?: string;
  msg?: string;
  svc?: string;
  sessionId?: string;
  agentId?: string;
  [k: string]: unknown;
}

export interface LogPage {
  entries: LogEntry[];
  nextOffset: number | null;
  truncated?: boolean;
}

export type LogSource = 'manager' | { agentId: string };

export interface FetchLogsParams {
  baseUrl: string;
  source: LogSource;
  date?: string;
  level?: string;
  q?: string;
  since?: number;
  limit?: number;
  offset?: number;
}

export async function fetchLogs(p: FetchLogsParams): Promise<LogPage> {
  await ensureFreshSession();
  const token = getManagerSessionToken();
  if (!token) throw new Error('unauthorized');

  const params = new URLSearchParams();
  if (p.date) params.set('date', p.date);
  if (p.level) params.set('level', p.level);
  if (p.q) params.set('q', p.q);
  if (p.since != null) params.set('since', String(p.since));
  if (p.limit != null) params.set('limit', String(p.limit));
  if (p.offset != null) params.set('offset', String(p.offset));

  const base = p.baseUrl.replace(/\/+$/, '');
  const path =
    p.source === 'manager'
      ? `${base}/api/v1/manager/logs`
      : `${base}/api/v1/agents/${encodeURIComponent(p.source.agentId)}/logs`;

  const res = await fetch(`${path}?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`fetch logs failed (${res.status})`);
  return (await res.json()) as LogPage;
}
