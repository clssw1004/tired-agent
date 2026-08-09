#!/usr/bin/env node

/**
 * CLI entry point for tired-agent.
 *
 * Provides the `tired-agent` command with subcommands and options:
 *
 *   tired-agent start [options]      启动 agent 守护进程（已装服务时重定向 systemd/launchctl）
 *   tired-agent stop | restart       停止 / 重启（同上，服务模式下委托系统服务管理器）
 *   tired-agent status               状态（服务模式下额外显示 supervisor 状态）
 *   tired-agent register <base64>    注册到 Manager 后退出
 *   tired-agent install [service]    安装为系统服务（Linux: systemd; macOS: launchd）
 *   tired-agent uninstall [service]  卸载服务（默认保留数据）
 *   tired-agent update [version]     升级 npm 包并重启服务
 *   tired-agent --version            版本号
 *   tired-agent --help               帮助
 *
 * All options can also be set via environment variables (see --help output).
 */

import { config as loadDotenv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { Command } from 'commander';
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, openSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  checkAgentStartGuard,
  findPortOccupant,
  isProcessAlive,
  pidFilePath,
  terminateProcess,
} from './util/process-utils.js';
import {
  delegateServiceCommand,
  installService,
  isRunningUnderSupervisor,
  isServiceInstalled,
  printServiceStatus,
  uninstallService,
  updateService,
} from './install-service.js';

// Load .env from package root (bundled defaults, lowest priority).
const __dirname = dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: resolve(__dirname, '../.env') });

// Load .env from the default data directory (user config).
// This runs after the package .env so user values override bundled defaults.
// dotenv does NOT override existing shell env vars, so shell env wins.
const userEnvPath = join(homedir(), '.tiredagent', '.env');
loadDotenv({ path: userEnvPath, override: true });

import { main } from './index.js';
import { type ServerConfig } from './config.js';

const pkg = JSON.parse(
  readFileSync(resolve(__dirname, '../package.json'), 'utf-8'),
);

const DEFAULT_DATA_DIR = join(homedir(), '.tiredagent');

async function run() {
  const program = new Command();

  program
    .name('tired-agent')
    .description('tired-agent — PTY session executor. Run interactive CLI tools remotely.')
    .version(pkg.version ?? '0.0.0');

  // ── start ─────────────────────────────────────────────────────
  program
    .command('start')
    .description('Start the agent daemon')
    .option('-p, --port <port>', `Port to listen on (env: PORT, default ${process.env['PORT'] ?? 8444})`, String(process.env['PORT'] ?? 8444))
    .option('-H, --host <address>', `Host to bind to (env: HOST, default 127.0.0.1; or 0.0.0.0 when --register is set)`, process.env['HOST'] ?? '')
    .option('-t, --token <token>', 'Bearer token for incoming auth (env: CLSSW_TOKEN)')
    .option('-d, --data-dir <path>', `Data directory (env: CLSSW_DATA, default ~/.tiredagent)`, process.env['CLSSW_DATA'] ?? DEFAULT_DATA_DIR)
    .option('-n, --name <name>', 'Agent name for Manager registration (env: CLSSW_AGENT_NAME, default: hostname)', process.env['CLSSW_AGENT_NAME'] ?? '')
    .option('--register <string>', 'Base64-encoded Manager registration string (env: CLSSW_REGISTER)', process.env['CLSSW_REGISTER'] ?? '')
    .option('--log-level <level>', `Log level (env: CLSSW_LOG_LEVEL, default info)`, process.env['CLSSW_LOG_LEVEL'] ?? 'info')
    .option('--log-dir <path>', `Log directory (env: CLSSW_LOG_DIR, default {dataDir}/logs)`, process.env['CLSSW_LOG_DIR'] ?? '')
    .option('--log-keep-days <n>', 'Retention days for log files (env: CLSSW_LOG_KEEP_DAYS, default 30)', process.env['CLSSW_LOG_KEEP_DAYS'] ?? '')
    .option('--log-max-size-mb <n>', 'Total log size cap in MB (env: CLSSW_LOG_MAX_SIZE_MB, default 10)', process.env['CLSSW_LOG_MAX_SIZE_MB'] ?? '')
    .option('--log-console', 'Also print logs to the console (env: CLSSW_LOG_CONSOLE=1)', process.env['CLSSW_LOG_CONSOLE'] === '1')
    .option('--sse-format <format>', 'SSE data format: base64 | hex', process.env['CLSSW_SSE_FORMAT'] ?? 'base64')
    .option('--sse-debug', 'Enable SSE hex dump logging', process.env['CLSSW_DEBUG_SSE'] === '1')
    .option('-D, --daemon', 'Run in background (detach from terminal)')
    .action(async (opts) => {
      // ── Managed-service mode: delegate to the platform supervisor ──
      // Skip delegation when *this* process was launched by the supervisor
      // itself (systemd/launchd set INVOCATION_ID / LaunchInstanceID). If we
      // delegated there, start would exit right after `systemctl start`, and
      // the supervisor's Restart=always would relaunch us into the same exit
      // forever — a crash loop. In that case run the daemon directly.
      if (isServiceInstalled() && !isRunningUnderSupervisor()) {
        console.log('tired-agent is installed as a system service — delegating to the service manager.');
        process.exit(delegateServiceCommand('start'));
        return;
      }
      // ── Daemon mode: fork a detached child and exit ───────────
      if (opts.daemon) {
        // Rebuild args without `--daemon` so the child runs in foreground.
        const args = process.argv
          .slice(2)
          .filter((a) => a !== '--daemon' && a !== '-D');
        const script = process.argv[1];
        if (!script) {
          console.error('Cannot determine script path');
          process.exit(1);
        }
        const { spawn } = await import('node:child_process');
        // Ensure the data directory exists so we can capture the daemon's
        // stderr even on a first run.
        mkdirSync(opts.dataDir, { recursive: true });
        // Capture the daemon's stderr so startup failures (port in use,
        // invalid config, …) are visible in this terminal instead of
        // being swallowed by stdio:'ignore'. On an early exit we print
        // the tail of that file.
        const errLogPath = join(opts.dataDir, 'daemon.err.log');
        let errFd: number | null = null;
        try {
          errFd = openSync(errLogPath, 'a');
        } catch {
          errFd = null;
        }
        const child = spawn(process.execPath, [script, ...args], {
          detached: true,
          stdio: ['ignore', 'ignore', errFd ?? 'ignore'],
          windowsHide: true,
        });
        child.unref();
        // Give the child a moment to bind (exit immediately if it dies early).
        const timer = setTimeout(() => {
          if (child.exitCode === null && !child.killed) {
            console.log(`Agent started in background (PID ${child.pid ?? 'unknown'}, PID file ${join(opts.dataDir, 'agent.pid')}).`);
            process.exit(0);
          }
        }, 500);
        child.on('exit', (code, sig) => {
          clearTimeout(timer);
          console.error(`Daemon exited immediately (code=${code}, signal=${sig}).`);
          const tail = readFileTail(errLogPath);
          if (tail) console.error(tail);
          process.exit(1);
        });
        child.on('error', (err: Error) => {
          clearTimeout(timer);
          console.error('Failed to start daemon:', err.message);
          process.exit(1);
        });
        // IMPORTANT: do NOT fall through to main(cfg) below — the watchdog
        // timer or child events will call process.exit when appropriate.
        return;
      }

      const registerString = opts.register || null;
      const host = opts.host || (registerString ? '0.0.0.0' : '127.0.0.1');
      const port = Number(opts.port);

      // ── Pre-flight guard: never blindly overwrite a live agent's PID
      // file. If the PID file points at a running agent that is bound to
      // our port, refuse to start a second copy.
      const guard = await checkAgentStartGuard(opts.dataDir, host, port);
      if (!guard.ok) {
        console.error(`Agent already running (PID ${guard.pid}) on ${host}:${port}.`);
        const occupant = await findPortOccupant(port);
        if (occupant) {
          console.error(`Port ${port} is held by: ${occupant}`);
        } else {
          console.error(`Check the listener with: lsof -nP -iTCP:${port} -sTCP:LISTEN`);
        }
        console.error('Use `tired-agent restart` to restart it, or `tired-agent stop` first.');
        process.exit(1);
      }
      if (guard.stalePid !== null) {
        const why = guard.staleReason === 'DEAD_PROCESS' ? 'dead' : 'not listening';
        console.warn(`Removing stale PID file (process ${guard.stalePid} is ${why}).`);
        try {
          unlinkSync(pidFilePath(opts.dataDir));
        } catch {
          /* ok */
        }
      }

      const cfg: ServerConfig = {
        port,
        host,
        token: opts.token ?? process.env['CLSSW_TOKEN'] ?? '',
        dataDir: opts.dataDir,
        logDir: opts.logDir || join(opts.dataDir, 'logs'),
        logLevel: opts.logLevel,
        logKeepDays: Number(opts.logKeepDays) > 0 ? Number(opts.logKeepDays) : 30,
        logMaxSizeMB: Number(opts.logMaxSizeMB) > 0 ? Number(opts.logMaxSizeMB) : 10,
        logConsole: opts.logConsole || (process.env['CLSSW_LOG_CONSOLE'] === undefined && process.stderr.isTTY === true),
        sseFormat: opts.sseFormat === 'hex' ? 'hex' : 'base64',
        sseDebugLog: !!opts.sseDebug,
        name: opts.name || hostname(),
        registerString,
      };
      // Ensure the data directory exists before writing PID file or starting.
      mkdirSync(opts.dataDir, { recursive: true });
      writeFileSync(pidFilePath(opts.dataDir), String(process.pid), 'utf-8');
      await main(cfg);
    });

  // ── register ──────────────────────────────────────────────────
  program
    .command('register <base64>')
    .description('Register with a Manager using a base64-encoded connection string, then exit')
    .option('-d, --data-dir <path>', `Data directory (default ~/.tiredagent)`, process.env['CLSSW_DATA'] ?? DEFAULT_DATA_DIR)
    .action(async (base64: string, opts) => {
      const { decodeRegisterString, registerWithManager, loadCredentials, saveCredentials } = await import('./register.js');
      const { randomUUID } = await import('node:crypto');

      const payload = decodeRegisterString(base64);
      // Default to 0.0.0.0 (auto-detect LAN IP) unless user explicitly sets HOST.
      const { detectLanIp } = await import('./register.js');
      const rawHost = process.env['HOST'];
      const host = rawHost && rawHost !== '0.0.0.0' ? rawHost : detectLanIp();
      const port = process.env['PORT'] ?? '8444';
      const agentBaseUrl = `http://${host}:${port}`;

      const saved = await loadCredentials(opts.dataDir);
      const agentKey = saved?.agentKey ?? randomUUID();
      const result = await registerWithManager(
        payload.managerUrl,
        hostname(),
        agentBaseUrl,
        agentKey,
      );
      await saveCredentials(opts.dataDir, { agentKey, id: result.id, token: result.token });
      console.log(`Registered with Manager at ${payload.managerUrl}`);
      console.log(`  Agent ID:  ${result.id}`);
      console.log(`  Token:     ${result.token.slice(0, 4)}****`);
      console.log(`  Agent key: ${agentKey}`);
      console.log(`Credentials saved to ${join(opts.dataDir, '.agent-credentials')}`);
    });

  // ── stop ──────────────────────────────────────────────────────
  program
    .command('stop')
    .description('Stop the running agent daemon')
    .option('-d, --data-dir <path>', `Data directory (default ~/.tiredagent)`, process.env['CLSSW_DATA'] ?? DEFAULT_DATA_DIR)
    .action(async (opts) => {
      // Managed-service mode: delegate to the platform supervisor.
      if (isServiceInstalled()) {
        console.log('tired-agent is installed as a system service — delegating to the service manager.');
        process.exit(delegateServiceCommand('stop'));
        return;
      }
      const pidFile = join(opts.dataDir, 'agent.pid');
      let pid: number;
      try {
        pid = Number(readFileSync(pidFile, 'utf-8').trim());
      } catch {
        console.error('Agent does not appear to be running (no PID file)');
        console.log('If the agent is running, kill it manually and remove the stale PID file first.');
        process.exit(1);
      }

      if (!isProcessAlive(pid)) {
        console.warn(`Agent PID ${pid} is not running; removing stale PID file.`);
        try {
          unlinkSync(pidFile);
        } catch {
          /* ok */
        }
        return;
      }

      // SIGTERM → wait for a graceful exit → SIGKILL. On Windows Node maps
      // both signals to forced termination, so this stays consistent there.
      const result = await terminateProcess(pid, { timeoutMs: 5000 });
      if (!result.exited) {
        console.error(`Agent (PID ${pid}) did not exit after SIGTERM + SIGKILL.`);
        process.exit(1);
      }
      try {
        unlinkSync(pidFile);
      } catch {
        /* ok */
      }
      console.log(`Agent (PID ${pid}) stopped.`);
    });

  // ── restart ───────────────────────────────────────────────────
  program
    .command('restart')
    .description('Restart the running agent daemon')
    .option('-d, --data-dir <path>', `Data directory (default ~/.tiredagent)`, process.env['CLSSW_DATA'] ?? DEFAULT_DATA_DIR)
    .action(async (opts) => {
      // Managed-service mode: delegate to the platform supervisor.
      if (isServiceInstalled()) {
        console.log('tired-agent is installed as a system service — delegating to the service manager.');
        process.exit(delegateServiceCommand('restart'));
        return;
      }
      const pidFile = join(opts.dataDir, 'agent.pid');
      let pid: number | null = null;
      try {
        pid = Number(readFileSync(pidFile, 'utf-8').trim());
      } catch { /* not running */ }

      if (pid) {
        console.log(`Stopping agent (PID ${pid})…`);
        if (!isProcessAlive(pid)) {
          console.warn(`Agent PID ${pid} is not running; skipping stop.`);
        } else {
          const result = await terminateProcess(pid, { timeoutMs: 5000 });
          if (!result.exited) {
            console.error(`Agent (PID ${pid}) did not stop after SIGTERM + SIGKILL.`);
            process.exit(1);
          }
        }
        try { unlinkSync(pidFile); } catch { /* ok */ }
        // Give the OS a beat to fully release the port before the
        // replacement daemon tries to bind it.
        await new Promise((r) => setTimeout(r, 300));
      }

      // Re-launch with a detached child (spawn + unref), so the new process
      // is not attached to the current console group and survives terminal close.
      const childArgs = process.argv
        .slice(2)
        .filter((a) => a !== 'restart');
      const script = process.argv[1];
      if (!script) {
        console.error('Cannot determine script path');
        process.exit(1);
      }
      const { spawn } = await import('node:child_process');
      mkdirSync(opts.dataDir, { recursive: true });
      // Capture the child's stderr so a failed restart (e.g. port still
      // in use) surfaces its reason instead of a bare exit code.
      const errLogPath = join(opts.dataDir, 'daemon.err.log');
      let errFd: number | null = null;
      try {
        errFd = openSync(errLogPath, 'a');
      } catch {
        errFd = null;
      }
      const child = spawn(process.execPath, [script, ...childArgs, 'start'], {
        detached: true,
        stdio: ['ignore', 'ignore', errFd ?? 'ignore'],
        windowsHide: true,
      });
      child.unref();
      const timer = setTimeout(() => {
        if (child.exitCode === null && !child.killed) {
          console.log('Agent restarted.');
          process.exit(0);
        }
      }, 500);
      child.on('exit', (code, sig) => {
        clearTimeout(timer);
        console.error(`Agent failed to restart (code=${code}, signal=${sig}).`);
        const tail = readFileTail(errLogPath);
        if (tail) console.error(tail);
        process.exit(1);
      });
      child.on('error', (err: Error) => {
        clearTimeout(timer);
        console.error('Failed to restart daemon:', err.message);
        process.exit(1);
      });
    });

  // ── status ────────────────────────────────────────────────────
  program
    .command('status')
    .description('Show agent status — running, registered, config')
    .option('-d, --data-dir <path>', `Data directory (default ~/.tiredagent)`, process.env['CLSSW_DATA'] ?? DEFAULT_DATA_DIR)
    .action(async (opts) => {
      // Managed-service mode: show supervisor status in addition to health.
      if (isServiceInstalled()) {
        printServiceStatus();
        console.log();
      }
      const { loadCredentials } = await import('./register.js');
      const creds = await loadCredentials(opts.dataDir);

      console.log(`Data dir:   ${opts.dataDir}`);
      console.log(`Registered: ${creds ? 'yes' : 'no'}`);
      if (creds) {
        console.log(`  Agent ID:  ${creds.id}`);
        console.log(`  Token:     ${creds.token.slice(0, 4)}****`);
        console.log(`  Agent key: ${creds.agentKey}`);
      }

      // Check if daemon is listening (configurable port from .env or default).
      const envPath = join(opts.dataDir, '.env');
      let agentPort = '8444';
      let agentHost = '127.0.0.1';
      try {
        const dotenv = readFileSync(envPath, 'utf-8');
        const portMatch = dotenv.match(/^PORT=(.+)$/m);
        if (portMatch?.[1]) agentPort = portMatch[1].trim();
        const hostMatch = dotenv.match(/^HOST=(.+)$/m);
        if (hostMatch?.[1]) agentHost = hostMatch[1].trim();
      } catch { /* .env doesn't exist yet */ }

      const healthUrl = `http://${agentHost}:${agentPort}/health`;
      try {
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) });
        const json = (await res.json()) as Record<string, unknown>;
        const ts = Number(json.ts ?? 0);
        const uptime = ts ? Math.floor((Date.now() - ts) / 1000) : 0;
        console.log(`Running:    yes — ${healthUrl}`);
        console.log(`  Uptime:   ${uptime}s`);
        if (json.name) console.log(`  Name:    ${json.name}`);
      } catch {
        console.log(`Running:    no`);
      }
    });

  // ── install / uninstall / update ─────────────────────────────
  program
    .command('install')
    .description('Install tired-agent as a managed system service (Linux: systemd user unit; macOS: launchd agent)')
    .argument('[what]', "What to install — 'service' (default)", 'service')
    .option('--register <base64>', 'Base64 Manager registration string embedded in the service command')
    .option('--dry-run', 'Preview the service config and commands without making changes')
    .option('-d, --data-dir <path>', `Data directory (env: CLSSW_DATA, default ~/.tiredagent)`, process.env['CLSSW_DATA'] ?? DEFAULT_DATA_DIR)
    .action(async (what, opts) => {
      if (what !== 'service') {
        console.error(`Unknown install target: ${what}`);
        process.exit(1);
      }
      process.exit(installService({ registerBase64: opts.register, dryRun: opts.dryRun, dataDir: opts.dataDir }));
    });

  program
    .command('uninstall')
    .description('Uninstall tired-agent managed service (keeps data unless --purge)')
    .argument('[what]', "What to uninstall — 'service' (default)", 'service')
    .option('--dry-run', 'Preview commands without making changes')
    .option('--purge', 'Also remove the data directory')
    .option('-d, --data-dir <path>', `Data directory (env: CLSSW_DATA, default ~/.tiredagent)`, process.env['CLSSW_DATA'] ?? DEFAULT_DATA_DIR)
    .action(async (what, opts) => {
      if (what !== 'service') {
        console.error(`Unknown uninstall target: ${what}`);
        process.exit(1);
      }
      process.exit(uninstallService({ dryRun: opts.dryRun, purge: opts.purge, dataDir: opts.dataDir }));
    });

  program
    .command('update')
    .description('Upgrade the installed service to the latest (or pinned) npm package and restart it')
    .argument('[version]', 'npm package version to install (default: latest)')
    .option('--dry-run', 'Preview commands without making changes')
    .action(async (version, opts) => {
      process.exit(updateService({ version, dryRun: opts.dryRun }));
    });

  await program.parseAsync(process.argv);
}

/**
 * Read the last ~2000 chars of a file (best-effort). Used by the daemon
 * watchdog to surface the child's stderr tail on an early exit.
 */
function readFileTail(file: string): string | null {
  try {
    if (!existsSync(file)) return null;
    const content = readFileSync(file, 'utf-8');
    const tail = content.slice(-2000).trim();
    return tail ? `--- ${file} tail ---\n${tail}` : null;
  } catch {
    return null;
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
