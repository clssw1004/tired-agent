/**
 * Unit tests for the manager's dual-write logger utilities (mirror of the
 * agent package): pretty formatter, date helpers, retention cleanup, and
 * legacy-file migration.
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  formatPretty,
  formatLocalTimeString,
  localDateString,
  cleanupOldLogs,
  removeLegacyLogs,
} from './util/log.js';

/** A realistic pino JSON line with base fields matching initLogger's. */
function baseLine(overrides: Record<string, unknown> = {}): string {
  const t = new Date(2026, 7, 8, 23, 38, 34, 398).getTime();
  return JSON.stringify({
    level: 30,
    time: t,
    pid: process.pid,
    hostname: 'host',
    svc: 'tired-agent-manager',
    name: 'manager',
    version: '0.2.2',
    msg: 'hello',
    ...overrides,
  });
}

describe('logger utilities', () => {
  it('formats local time as YYYY-MM-DD HH:mm:ss.SSS', () => {
    const d = new Date(2026, 7, 8, 23, 38, 34, 398);
    expect(formatLocalTimeString(d)).toBe('2026-08-08 23:38:34.398');
  });

  it('formats the local date as YYYY-MM-DD for file names', () => {
    expect(localDateString(new Date(2026, 7, 8, 23, 38))).toBe('2026-08-08');
  });

  it('renders a readable line with time, level, [name], key fields and msg', () => {
    const out = formatPretty(baseLine({ sessionId: 'abc', cmd: 'opencode', pid: 4242 }));
    expect(out).toMatch(/^2026-08-08 23:38:34\.398/);
    expect(out).toContain('INFO');
    expect(out).toContain('[manager]');
    expect(out).toContain('sessionId=abc');
    expect(out).toContain('cmd=opencode');
    expect(out).toContain('pid=4242');
    expect(out.endsWith('hello')).toBe(true);
  });

  it('hides the daemon process pid (base pid) by default', () => {
    expect(formatPretty(baseLine())).not.toContain(`pid=${process.pid}`);
  });

  it('masks sensitive values and query tokens', () => {
    const out = formatPretty(
      baseLine({
        token: 'SECRET123',
        access_token: 'SECRET2',
        tokenHint: 'abcd****',
        password: 'pw',
        url: 'http://x?access_token=SECRET',
      }),
    );
    expect(out).not.toContain('SECRET123');
    expect(out).not.toContain('SECRET2');
    expect(out).toContain('token=***');
    expect(out).toContain('access_token=***');
    expect(out).toContain('password=***');
    // tokenHint is a truncated hint — shown as-is (safe), not masked.
    expect(out).toContain('tokenHint=abcd****');
    expect(out).not.toContain('access_token=SECRET');
  });

  it('marks error level and appends the stack', () => {
    const out = formatPretty(
      baseLine({
        level: 50,
        err: {
          type: 'Error',
          message: 'boom',
          stack: 'Error: boom\n    at foo (a.ts:1:2)\n    at bar (b.ts:3:4)',
        },
        msg: 'request failed',
      }),
    );
    expect(out).toContain('ERROR');
    expect(out).toContain('err="boom"');
    expect(out).toContain('at foo (a.ts:1:2)');
    expect(out).toContain('at bar (b.ts:3:4)');
  });

  it('returns the raw line when JSON cannot be parsed', () => {
    expect(formatPretty('not-json {{{')).toBe('not-json {{{');
  });

  it('truncates overly long string values', () => {
    const out = formatPretty(baseLine({ dump: 'x'.repeat(500) }));
    expect(out.length).toBeLessThan(300);
    expect(out).toContain('…');
  });

  it('adds ANSI colors when color is true', () => {
    expect(formatPretty(baseLine(), true)).toContain('\x1b[');
  });

  it('cleans up dated files older than keepDays but keeps recent + non-matching', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tired-mgr-logutil-clean-'));
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const old = localDateString(new Date(now - 40 * day));
    const recent = localDateString(new Date(now - 5 * day));
    const today = localDateString(new Date(now));
    writeFileSync(join(dir, `manager-${old}.log`), '');
    writeFileSync(join(dir, `manager-${recent}.log`), '');
    writeFileSync(join(dir, `manager-${recent}.jsonl`), '');
    writeFileSync(join(dir, `manager-${today}.log`), '');
    writeFileSync(join(dir, 'manager.log'), '');
    writeFileSync(join(dir, 'other.log'), '');

    cleanupOldLogs(dir, 'manager', 7);

    expect(readdirSync(dir).sort()).toEqual(
      [`manager-${recent}.jsonl`, `manager-${recent}.log`, `manager-${today}.log`, 'manager.log', 'other.log'].sort(),
    );
    expect(existsSync(join(dir, `manager-${old}.log`))).toBe(false);
  });

  it('removes legacy manager.log and manager.N.log but keeps dated files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tired-mgr-logutil-legacy-'));
    writeFileSync(join(dir, 'manager.log'), '');
    writeFileSync(join(dir, 'manager.1.log'), '');
    writeFileSync(join(dir, 'manager.5.log'), '');
    writeFileSync(join(dir, 'manager-2026-08-08.log'), '');
    writeFileSync(join(dir, 'agent.log'), '');

    removeLegacyLogs(dir, 'manager');

    expect(readdirSync(dir).sort()).toEqual(['agent.log', 'manager-2026-08-08.log']);
  });

  it('enforces a total-size quota, deleting the oldest files first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tired-mgr-logutil-quota-'));
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const d1 = localDateString(new Date(now - 2 * day));
    const d2 = localDateString(new Date(now - 1 * day));
    const d3 = localDateString(new Date(now));
    writeFileSync(join(dir, `manager-${d1}.log`), 'x'.repeat(200));
    writeFileSync(join(dir, `manager-${d2}.log`), 'x'.repeat(400));
    writeFileSync(join(dir, `manager-${d3}.log`), 'x'.repeat(300));

    cleanupOldLogs(dir, 'manager', 7, 500);

    expect(readdirSync(dir).sort()).toEqual([`manager-${d3}.log`]);
  });

  it('removes expired files before applying the quota', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tired-mgr-logutil-quota-'));
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const dOld = localDateString(new Date(now - 10 * day));
    const dNew = localDateString(new Date(now));
    writeFileSync(join(dir, `manager-${dOld}.log`), 'x'.repeat(1000));
    writeFileSync(join(dir, `manager-${dNew}.log`), 'x'.repeat(400));

    cleanupOldLogs(dir, 'manager', 7, 10000);

    expect(readdirSync(dir).sort()).toEqual([`manager-${dNew}.log`]);
  });
});
