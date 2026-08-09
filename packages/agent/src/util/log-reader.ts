/**
 * Structured-log reader for the dual-write logger's `.jsonl` side.
 *
 * Used by the log viewer API (web + mobile) to read and filter a daemon's
 * own logs by date/level/keyword/time, with offset pagination.
 *
 * Reads synchronously; a single day file larger than MAX_READ_BYTES is
 * tail-read (last N bytes) and flagged `truncated`.
 */

import {
  readdirSync,
  readFileSync,
  statSync,
  openSync,
  readSync,
  closeSync,
} from 'node:fs';
import { join } from 'node:path';

export interface LogQuery {
  /** YYYY-MM-DD to read (default: today). */
  date?: string;
  /** Minimum level label: trace|debug|info|warn|error|fatal. */
  level?: string;
  /** Case-insensitive substring over the serialized entry. */
  q?: string;
  /** Only entries with time >= since (epoch ms). */
  since?: number;
  /** Page size [1,1000], default 200. */
  limit?: number;
  /** Skip the first `offset` matching entries (newest first). */
  offset?: number;
}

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
  /** Next offset for "load older", or null when no more entries. */
  nextOffset: number | null;
  /** True when a large file was tail-cut (earliest entries may be missing). */
  truncated?: boolean;
}

const LEVEL_NUM: Record<string, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};
const LEVEL_NAMES: Record<number, string> = {
  10: 'TRACE',
  20: 'DEBUG',
  30: 'INFO',
  40: 'WARN',
  50: 'ERROR',
  60: 'FATAL',
};

/** Hoisted context fields — surfaced at the top of each API entry. */
const HOISTED = [
  'sessionId',
  'agentId',
  'cmd',
  'pid',
  'exitCode',
  'durationMs',
  'method',
  'url',
  'status',
  'ip',
];
/** Raw fields not spread onto the entry (pino metadata). */
const META = new Set(['time', 'level', 'msg', 'pid', 'hostname', 'v', 'timeStr']);

const MAX_READ_BYTES = 50 * 1024 * 1024; // 50 MB per file
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

function defaultDateString(): string {
  const d = new Date();
  const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Read a file, tail-cutting anything over MAX_READ_BYTES. */
function readTail(path: string): { text: string; truncated: boolean } {
  const size = statSync(path).size;
  if (size <= MAX_READ_BYTES) {
    return { text: readFileSync(path, 'utf-8'), truncated: false };
  }
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(MAX_READ_BYTES);
    readSync(fd, buf, 0, MAX_READ_BYTES, size - MAX_READ_BYTES);
    return { text: buf.toString('utf-8'), truncated: true };
  } finally {
    closeSync(fd);
  }
}

function toLogEntry(raw: Record<string, unknown>): LogEntry {
  const level = typeof raw.level === 'number' ? raw.level : 30;
  const entry: LogEntry = {
    time: typeof raw.time === 'number' ? raw.time : 0,
    level,
    levelLabel: LEVEL_NAMES[level] ?? 'INFO',
  };
  if (typeof raw.timeStr === 'string') entry.timeStr = raw.timeStr;
  if (typeof raw.msg === 'string') entry.msg = raw.msg;
  if (typeof raw.svc === 'string') entry.svc = raw.svc;
  for (const k of HOISTED) {
    if (raw[k] === undefined) continue;
    // Hide the daemon's own pid (mirrors the pretty formatter) — only surface
    // context pids like a session's child process.
    if (k === 'pid' && raw.pid === process.pid) continue;
    (entry as Record<string, unknown>)[k] = raw[k];
  }
  for (const [k, v] of Object.entries(raw)) {
    if (META.has(k) || k in entry) continue;
    (entry as Record<string, unknown>)[k] = v;
  }
  return entry;
}

/** Enumerate the jsonl files for one day (including `-1`, `-2` split suffixes). */
function filesForDate(logDir: string, name: string, date: string): string[] {
  let names: string[];
  try {
    names = readdirSync(logDir);
  } catch {
    return [];
  }
  const re = new RegExp(`^${escapeRegExp(name)}-${date}(?:\\.\\d+)?\\.jsonl$`);
  return names
    .filter((f) => re.test(f))
    .sort((a, b) => {
      // base file (no suffix) first, then -1, -2, … (oldest → newest)
      const sa = a.match(/\.(\d+)\.jsonl$/) ? Number(a.match(/\.(\d+)\.jsonl$/)![1]) : 0;
      const sb = b.match(/\.(\d+)\.jsonl$/) ? Number(b.match(/\.(\d+)\.jsonl$/)![1]) : 0;
      return sa - sb;
    });
}

export function readLogs(opts: { logDir: string; name: string; q: LogQuery }): LogPage {
  const { logDir, name, q } = opts;
  const date = q.date ?? defaultDateString();
  const minLevel = q.level ? (LEVEL_NUM[q.level] ?? 0) : 0;
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(q.limit ?? DEFAULT_LIMIT)));
  const offset = Math.max(0, Math.floor(q.offset ?? 0));
  const needle = q.q ? q.q.toLowerCase() : '';

  const entries: LogEntry[] = [];
  let truncated = false;

  for (const file of filesForDate(logDir, name, date)) {
    const { text, truncated: t } = readTail(join(logDir, file));
    if (t) truncated = true;
    for (const rawLine of text.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(trimmed);
      } catch {
        continue; // skip corrupt / partial lines
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const o = raw as Record<string, unknown>;
      const level = typeof o.level === 'number' ? o.level : 30;
      if (level < minLevel) continue;
      const time = typeof o.time === 'number' ? o.time : 0;
      if (q.since != null && time < q.since) continue;
      if (needle && !JSON.stringify(o).toLowerCase().includes(needle)) continue;
      entries.push(toLogEntry(o));
    }
  }

  // Newest first.
  entries.sort((a, b) => b.time - a.time);

  const page: LogPage = { entries: entries.slice(offset, offset + limit), nextOffset: null };
  if (offset + page.entries.length < entries.length) {
    page.nextOffset = offset + page.entries.length;
  }
  if (truncated) page.truncated = true;
  return page;
}
