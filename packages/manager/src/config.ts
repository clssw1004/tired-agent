/**
 * Manager configuration — sourced from CLI args and environment variables.
 *
 * CLI args take precedence over env vars; defaults are documented inline.
 *
 * Unlike the server (which has the agent's PTY token), the manager's token
 * is an *admin* secret: presenting it lets the holder mint a session token
 * via /v1/manager/auth/login and then CRUD the agent registry.
 */

import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Anchor default paths to the manager package root (not CWD) so the
// daemon finds the SPA regardless of where it was launched from.
const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(__dirname, '..');

/**
 * Default TTLs. Overridable via CLI / env so operators can tune the
 * session/refresh window without rebuilding.
 *
 * Both mobile and web clients receive the absolute `sessionExpiresIn` /
 * `refreshExpiresIn` in the login response so they don't bake constants.
 */
export const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface ManagerConfig {
  /** Port to listen on. */
  port: number;
  /** Host to bind on. Default 127.0.0.1 (loopback only). Override for LAN use. */
  host: string;
  /** Admin token required to log in. */
  token: string;
  /** Directory where the manager's SQLite DB lives. */
  dataDir: string;
  /** Log level (default: info). */
  logLevel: string;
  /** Directory for the dual-write log files (default {dataDir}/logs). */
  logDir: string;
  /** Retention in days for log files (default 30). */
  logKeepDays: number;
  /** Total-size cap for all log files in MB (default 10). */
  logMaxSizeMB: number;
  /** Also pretty-print to stderr (default on — keeps current stderr behavior). */
  logConsole: boolean;
  /** Filesystem path to the built SPA. */
  webDistPath: string;
  /** CORS origin value for the Fastify cors plugin. */
  corsOrigin: string;
  /** sessionToken TTL (ms). Per RFC, short-lived (minutes to hours). */
  sessionTtlMs: number;
  /** refreshToken TTL (ms). Long-lived; sliding on use. */
  refreshTtlMs: number;
}

function parseInt10(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseArgs(argv: string[]): Partial<ManagerConfig> {
  const out: Partial<ManagerConfig> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--port':
      case '-p':
        if (next) { out.port = parseInt10(next, out.port ?? 8443); i++; }
        break;
      case '--host':
      case '-h':
        if (next) { out.host = next; i++; }
        break;
      case '--token':
      case '-t':
        if (next) { out.token = next; i++; }
        break;
      case '--data':
      case '-d':
        if (next) { out.dataDir = resolve(next); i++; }
        break;
      case '--web-dist':
      case '-w':
        if (next) { out.webDistPath = resolve(next); i++; }
        break;
      case '--cors-origin':
        if (next) { out.corsOrigin = next; i++; }
        break;
      case '--session-ttl-ms':
        if (next) { out.sessionTtlMs = parseInt10(next, DEFAULT_SESSION_TTL_MS); i++; }
        break;
      case '--refresh-ttl-ms':
        if (next) { out.refreshTtlMs = parseInt10(next, DEFAULT_REFRESH_TTL_MS); i++; }
        break;
      case '--log-level':
        if (next) { out.logLevel = next; i++; }
        break;
      case '--log-dir':
        if (next) { out.logDir = resolve(next); i++; }
        break;
      case '--log-keep-days':
        if (next) { out.logKeepDays = parseInt10(next, 30); i++; }
        break;
      case '--log-max-size-mb':
        if (next) { out.logMaxSizeMB = parseInt10(next, 10); i++; }
        break;
      case '--log-console':
        out.logConsole = true;
        break;
      case '--no-log-console':
        out.logConsole = false;
        break;
    }
  }
  return out;
}

export function loadConfig(argv: string[]): ManagerConfig {
  const cli = parseArgs(argv);
  const env = process.env;
  const dataDir = cli.dataDir ?? resolve(env.CLSSW_MANAGER_DATA ?? './data');

  return {
    port: cli.port ?? parseInt10(env.CLSSW_MANAGER_PORT, 8443),
    host: cli.host ?? env.CLSSW_MANAGER_HOST ?? '127.0.0.1',
    token: cli.token ?? env.CLSSW_MANAGER_TOKEN ?? '',
    dataDir,
    webDistPath:
      cli.webDistPath ?? resolve(env.CLSSW_MANAGER_WEB_DIST ?? resolve(PACKAGE_ROOT, '../web/dist')),
    corsOrigin: cli.corsOrigin ?? env.CORS_ORIGIN ?? '*',
    sessionTtlMs:
      cli.sessionTtlMs ??
      parseInt10(env.CLSSW_MANAGER_SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS),
    refreshTtlMs:
      cli.refreshTtlMs ??
      parseInt10(env.CLSSW_MANAGER_REFRESH_TTL_MS, DEFAULT_REFRESH_TTL_MS),
    logLevel: cli.logLevel ?? env.CLSSW_MANAGER_LOG_LEVEL ?? 'info',
    logDir: cli.logDir
      ? resolve(cli.logDir)
      : resolve(env.CLSSW_MANAGER_LOG_DIR ?? join(dataDir, 'logs')),
    logKeepDays: cli.logKeepDays ?? parseInt10(env.CLSSW_MANAGER_LOG_KEEP_DAYS, 30),
    logMaxSizeMB: cli.logMaxSizeMB ?? parseInt10(env.CLSSW_MANAGER_LOG_MAX_SIZE_MB, 10),
    logConsole: cli.logConsole ?? env.CLSSW_MANAGER_LOG_CONSOLE !== '0',
  };
}

/**
 * Throw a clear error if the configuration is unusable.
 * Called once during startup.
 */
export function validateConfig(cfg: ManagerConfig): void {
  if (!cfg.token || cfg.token.length < 8) {
    throw new Error(
      'Refusing to start: --token (or CLSSW_MANAGER_TOKEN) must be at least 8 chars. ' +
        'Generate one with `openssl rand -hex 16`.',
    );
  }
  const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
  if (!LOG_LEVELS.includes(cfg.logLevel)) {
    throw new Error(
      `Refusing to start: invalid --log-level "${cfg.logLevel}" (expected one of ${LOG_LEVELS.join(', ')})`,
    );
  }
  if (cfg.logKeepDays < 1 || cfg.logKeepDays > 3650) {
    throw new Error(`Refusing to start: --log-keep-days must be between 1 and 3650`);
  }
  if (cfg.logMaxSizeMB < 1 || cfg.logMaxSizeMB > 102400) {
    throw new Error(`Refusing to start: --log-max-size-mb must be between 1 and 102400`);
  }
  if (cfg.port < 1 || cfg.port > 65535) {
    throw new Error(`Refusing to start: invalid port ${cfg.port}`);
  }
  if (cfg.sessionTtlMs < 60 * 1000) {
    throw new Error(`Refusing to start: --session-ttl-ms must be ≥ 60000 (1 minute)`);
  }
  if (cfg.refreshTtlMs < cfg.sessionTtlMs) {
    throw new Error(
      `Refusing to start: --refresh-ttl-ms (${cfg.refreshTtlMs}) must be ≥ sessionTtlMs (${cfg.sessionTtlMs})`,
    );
  }
}
