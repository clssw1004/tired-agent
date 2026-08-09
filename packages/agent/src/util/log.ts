/**
 * Structured, dual-write logger with day-based rotation.
 *
 * Every log entry is written twice:
 *   - `<name>-YYYY-MM-DD.log`   — human-readable (formatted local time,
 *     level, [svc], key context fields first, error stacks appended)
 *   - `<name>-YYYY-MM-DD.jsonl` — raw pino JSON (structured, machine-parseable)
 *
 * Files roll over by day (filename embeds the date); a single day's file is
 * split into `-1`, `-2`, … suffixes past MAX_FILE_SIZE. Old files older than
 * `keepDays` are cleaned on startup and hourly. `consoleMirror` additionally
 * pretty-prints to stderr (colored on a TTY).
 *
 * Usage:
 *   import { log, initLogger } from './util/log.js';
 *   initLogger({ logDir: '/path/to/logs', level: 'info', name: 'agent' });
 *   log.info({ sessionId }, 'session created');
 *
 * `log` is an ES-module live binding: once {@link initLogger} swaps the
 * instance, every module that imported `log` sees it (a silent stub before
 * init, so importing the module is always safe).
 */

import { Writable } from 'node:stream';
import {
  openSync,
  writeSync,
  closeSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  readFileSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import pino from 'pino';

// ─── Types ──────────────────────────────────────────────────────

export interface LoggerConfig {
  /** Directory for the dual-write files. Empty → stderr only. */
  logDir?: string;
  /** Log level (default: info). */
  level?: string;
  /** File prefix + log identity ('agent' | 'manager'). */
  name: 'agent' | 'manager';
  /** Service label written into every line (default `tired-agent-${name}`). */
  svc?: string;
  /** Retention in days (default 30). */
  keepDays?: number;
  /**
   * Total-size cap across all this logger's files (bytes). When exceeded,
   * the oldest files are removed until under the cap. Default 10 MB.
   */
  maxTotalBytes?: number;
  /** Also pretty-print to stderr (colored on a TTY). */
  consoleMirror?: boolean;
}

// ─── Formatting helpers ──────────────────────────────────────────

const DEFAULT_MAX_TOTAL_BYTES = 10 * 1024 * 1024; // 10 MB total cap across all log files
const RETAIN_INTERVAL_MS = 60 * 60 * 1000; // hourly retention sweep
const MAX_FIELD_LEN = 200;

const LEVEL_LABELS: Record<number, string> = {
  10: 'TRACE',
  20: 'DEBUG',
  30: 'INFO',
  40: 'WARN',
  50: 'ERROR',
  60: 'FATAL',
};
const LEVEL_COLORS: Record<number, string> = {
  10: '\x1b[36m',
  20: '\x1b[36m',
  30: '\x1b[32m',
  40: '\x1b[33m',
  50: '\x1b[31m',
  60: '\x1b[1;31m',
};

/** Key fields surfaced at the front of the pretty line, in this order. */
const FIELD_ORDER = [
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
  'name',
  'count',
  'removed',
  'signal',
  'fromOffset',
  'cols',
  'rows',
  'code',
];

/** Fields handled structurally (time, level, err, base fields) — not rendered as key=val. */
const META_KEYS = new Set([
  'time',
  'timeStr',
  'level',
  'msg',
  'pid',
  'hostname',
  'v',
  'svc',
  'name',
  'version',
  'err',
  'error',
  'stack',
]);

const SENSITIVE_KEY_RE = /token|secret|password|credential/i;
// Scrub query-style `key=value` tokens embedded inside string values.
const SENSITIVE_VALUE_RE = /([?&](?:access_token|token|sessionToken|refreshToken|password|secret|credential)=)[^&\s]*/gi;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
function pad3(n: number): string {
  return n < 100 ? (n < 10 ? `00${n}` : `0${n}`) : String(n);
}

/** Local time `YYYY-MM-DD HH:mm:ss.SSS` — used in both formats. */
export function formatLocalTimeString(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

/** Local date `YYYY-MM-DD` — used for per-day file names. */
export function localDateString(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function isSensitiveKey(k: string): boolean {
  // Truncated hints (e.g. tokenHint: "abcd****") are already safe to show.
  if (/Hint$/i.test(k)) return false;
  return SENSITIVE_KEY_RE.test(k);
}

function maskSensitive(s: string): string {
  return s.replace(SENSITIVE_VALUE_RE, '$1***');
}

function formatValue(v: unknown): string {
  if (typeof v === 'string') {
    const s = maskSensitive(v);
    return s.length > MAX_FIELD_LEN ? `${s.slice(0, MAX_FIELD_LEN)}…` : s;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object') {
    if (v === null) return 'null';
    const s = maskSensitive(JSON.stringify(v));
    return s.length > MAX_FIELD_LEN ? `${s.slice(0, MAX_FIELD_LEN)}…` : s;
  }
  return String(v);
}

function formatTime(o: Record<string, unknown>): string {
  if (typeof o.time === 'number' && Number.isFinite(o.time)) {
    return formatLocalTimeString(new Date(o.time));
  }
  if (typeof o.timeStr === 'string') return o.timeStr;
  return '';
}

/**
 * Render one pino JSON line as a human-readable line.
 * Plain text by default; pass `color` for a TTY (ANSI level colors).
 */
export function formatPretty(line: string, color = false): string {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return line;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return line;
  const o = obj as Record<string, unknown>;

  const lvl = typeof o.level === 'number' ? o.level : 30;
  const ts = formatTime(o);
  const label = (LEVEL_LABELS[lvl] ?? 'INFO').padEnd(5);
  const colorLabel = color ? `${LEVEL_COLORS[lvl] ?? ''}${label}\x1b[0m` : label;
  const svc = typeof o.svc === 'string' ? o.svc : '';
  const shortName = svc.replace(/^tired-agent-/, '');
  const msg = typeof o.msg === 'string' ? o.msg : '';

  const fields: string[] = [];
  const done = new Set<string>();
  const add = (k: string, v: unknown) => {
    if (done.has(k) || v === undefined || v === null) return;
    done.add(k);
    fields.push(`${k}=${isSensitiveKey(k) ? '***' : formatValue(v)}`);
  };

  for (const k of FIELD_ORDER) {
    if (!(k in o)) continue;
    // Hide the daemon's own pid / base name — only surface context overrides.
    if (k === 'pid' && o.pid === process.pid) continue;
    if (k === 'name' && shortName && o.name === shortName) continue;
    add(k, o[k]);
  }
  for (const [k, v] of Object.entries(o)) {
    if (META_KEYS.has(k) || done.has(k)) continue;
    add(k, v);
  }

  const parts = [ts, colorLabel, shortName ? `[${shortName}]` : '', fields.join(' '), msg].filter((p) => p.length > 0);
  let out = parts.join('  ');

  const errRaw =
    typeof o.err === 'object' && o.err !== null
      ? o.err
      : typeof o.error === 'object' && o.error !== null
        ? o.error
        : null;
  const errObj = errRaw as { message?: string; stack?: string } | null;
  if (errObj) {
    if (errObj.message) out += `  err="${maskSensitive(errObj.message)}"`;
    if (typeof errObj.stack === 'string') {
      const frames = errObj.stack.split('\n').slice(1);
      if (frames.length) out += `\n${frames.map((f) => `    ${f}`).join('\n')}`;
    }
  } else if (typeof o.stack === 'string') {
    const frames = o.stack.split('\n').slice(1);
    if (frames.length) out += `\n${frames.map((f) => `    ${f}`).join('\n')}`;
  }

  return out;
}

// ─── Day-rotating file stream ────────────────────────────────────

/**
 * A Writable that opens `<name>-YYYY-MM-DD.<ext>` for the current local day
 * and switches files when the date changes (or a day file exceeds `maxFileSize`).
 * Writes synchronously so a single line never straddles two files and nothing
 * is lost on crash.
 */
class DayFileStream extends Writable {
  private fd: number | null = null;
  private openDate = '';
  private suffix = 0;
  private size = 0;

  constructor(
    private dir: string,
    private name: string,
    private ext: '.log' | '.jsonl',
    private fmt: (line: string) => string,
    private maxFileSize: number,
  ) {
    super();
  }

  private ensureOpen(): void {
    const date = localDateString(new Date());
    if (this.fd !== null && date === this.openDate) return;
    this.closeFd();
    this.openDate = date;
    this.suffix = 0;
    this.size = 0;
    this.fd = openSync(join(this.dir, `${this.name}-${date}${this.ext}`), 'a');
  }

  private closeFd(): void {
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch {
        /* ignore */
      }
      this.fd = null;
    }
  }

  override _write(chunk: Buffer, _enc: unknown, cb: (e?: Error | null) => void): void {
    try {
      this.ensureOpen();
      const text = (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)).replace(/\r?\n$/, '');
      const buf = Buffer.from(`${this.fmt(text)}\n`);
      if (this.size + buf.length > this.maxFileSize) {
        this.closeFd();
        this.suffix += 1;
        this.size = 0;
        this.fd = openSync(join(this.dir, `${this.name}-${this.openDate}.${this.suffix}${this.ext}`), 'a');
      }
      writeSync(this.fd!, buf);
      this.size += buf.length;
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  override _final(cb: () => void): void {
    this.closeFd();
    cb();
  }

  override _destroy(_err: unknown, cb: () => void): void {
    this.closeFd();
    cb();
  }
}

/** stderr mirror that pretty-prints each line (colored when the terminal is a TTY). */
function stderrPrettyStream(): Writable {
  const s = new Writable({
    write(chunk, _enc, cb) {
      try {
        const text = String(chunk).replace(/\r?\n$/, '');
        process.stderr.write(`${formatPretty(text, process.stderr.isTTY === true)}\n`);
      } catch {
        /* best-effort */
      }
      cb();
    },
  });
  s.on('error', () => {});
  return s;
}

// ─── Retention / migration ───────────────────────────────────────

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function datedFileRe(name: string): RegExp {
  return new RegExp(`^${escapeRegExp(name)}-(\\d{4}-\\d{2}-\\d{2})(?:\\.(\\d+))?\\.(?:log|jsonl)$`);
}

/** Sort key for a dated file: date then split suffix (oldest → newest). */
function dateSortKey(name: string, f: string): string {
  const m = f.match(datedFileRe(name));
  const suffix = m?.[2] ? Number(m[2]) : 0;
  return `${m?.[1] ?? ''}-${String(suffix).padStart(6, '0')}`;
}

/**
 * Delete `<name>-YYYY-MM-DD*` files whose date is older than `keepDays`, then —
 * if the total size of the remaining files exceeds `maxTotalBytes` — drop the
 * oldest files until the cap is met. This bounds total disk usage: light days
 * keep more history, heavy days are trimmed to the quota.
 */
export function cleanupOldLogs(
  logDir: string,
  name: string,
  keepDays: number,
  maxTotalBytes = Infinity,
): void {
  const cutoff = new Date();
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - keepDays);

  let files: string[];
  try {
    files = readdirSync(logDir);
  } catch {
    return;
  }
  const re = datedFileRe(name);
  for (const f of files) {
    const m = f.match(re);
    if (!m) continue;
    const dayStr = m[1]!;
    const y = Number(dayStr.slice(0, 4));
    const mo = Number(dayStr.slice(5, 7));
    const d = Number(dayStr.slice(8, 10));
    const fileDate = new Date(y, mo - 1, d);
    if (fileDate < cutoff) {
      try {
        unlinkSync(join(logDir, f));
      } catch {
        /* ignore */
      }
    }
  }

  // ── Total-size quota ───────────────────────────────────────────────────
  if (!Number.isFinite(maxTotalBytes)) return;
  const matches = files.filter((f) => re.test(f));
  if (matches.length === 0) return;

  // Oldest first so we always keep the most recent logs.
  matches.sort((a, b) => {
    const ka = dateSortKey(name, a);
    const kb = dateSortKey(name, b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  let total = 0;
  for (const f of matches) {
    try {
      total += statSync(join(logDir, f)).size;
    } catch {
      /* ignore */
    }
  }
  for (const f of matches) {
    if (total <= maxTotalBytes) break;
    try {
      const s = statSync(join(logDir, f)).size;
      unlinkSync(join(logDir, f));
      total -= s;
    } catch {
      /* ignore */
    }
  }
}

/**
 * One-time migration: delete the old size-rotation scheme files
 * (`<name>.log`, `<name>.1.log`, …) that predate the day-based naming.
 */
export function removeLegacyLogs(logDir: string, name: string): void {
  let files: string[];
  try {
    files = readdirSync(logDir);
  } catch {
    return;
  }
  const re = new RegExp(`^${escapeRegExp(name)}(?:\\.\\d+)?\\.log$`);
  for (const f of files) {
    if (re.test(f)) {
      try {
        unlinkSync(join(logDir, f));
      } catch {
        /* ignore */
      }
    }
  }
}

function readVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(resolve(here, '../../package.json'), 'utf-8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// ─── Live binding ───────────────────────────────────────────────

const _stub = pino({ level: 'silent' });

// eslint-disable-next-line prefer-const
export let log: pino.Logger = _stub;

let _retainTimer: ReturnType<typeof setInterval> | null = null;

// ─── Initialisation ─────────────────────────────────────────────

/**
 * Initialise (or re-initialise) the logger. Call once at startup after
 * config is loaded and before any application log lines are emitted.
 */
export function initLogger(cfg: LoggerConfig): void {
  if (_retainTimer) {
    clearInterval(_retainTimer);
    _retainTimer = null;
  }

  const level = cfg.level ?? 'info';
  const name = cfg.name ?? 'unknown';
  const svc = cfg.svc ?? `tired-agent-${name}`;
  const version = readVersion();

  const baseOpts: pino.LoggerOptions = {
    level,
    base: { pid: process.pid, hostname: hostname(), svc, name, version },
    mixin: () => ({ timeStr: formatLocalTimeString(new Date()) }),
    serializers: { err: pino.stdSerializers.err, error: pino.stdSerializers.err },
  };

  const streams: pino.DestinationStream[] = [];

  if (cfg.logDir) {
    mkdirSync(cfg.logDir, { recursive: true });
    // Total cap across all files (default 10 MB). Each format is capped at
    // half the quota so the dual-write pair never exceeds the total by itself.
    const maxTotalBytes = cfg.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    const maxFileSize = Math.max(64 * 1024, Math.floor(maxTotalBytes / 2));

    const jsonl = new DayFileStream(cfg.logDir, name, '.jsonl', (l) => l, maxFileSize);
    const pretty = new DayFileStream(cfg.logDir, name, '.log', (l) => formatPretty(l, false), maxFileSize);
    // A full disk must not crash the daemon — swallow destination errors.
    jsonl.on('error', () => {});
    pretty.on('error', () => {});
    streams.push(jsonl, pretty);

    try {
      cleanupOldLogs(cfg.logDir, name, cfg.keepDays ?? 30, maxTotalBytes);
    } catch {
      /* best-effort */
    }
    try {
      removeLegacyLogs(cfg.logDir, name);
    } catch {
      /* best-effort */
    }

    _retainTimer = setInterval(() => {
      try {
        cleanupOldLogs(cfg.logDir!, name, cfg.keepDays ?? 30, maxTotalBytes);
      } catch {
        /* best-effort */
      }
    }, RETAIN_INTERVAL_MS);
    _retainTimer.unref();
  }

  if (cfg.consoleMirror) {
    streams.push(stderrPrettyStream());
  }

  log = streams.length > 0 ? pino(baseOpts, pino.multistream(streams)) : pino(baseOpts);
}
