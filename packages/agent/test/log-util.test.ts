/**
 * Unit tests for the dual-write logger utilities: pretty formatter,
 * date helpers, retention cleanup, and legacy-file migration.
 *
 * Uses real temporary directories so retention/cleanup semantics are
 * exercised against the actual filesystem.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  formatPretty,
  formatLocalTimeString,
  localDateString,
  cleanupOldLogs,
  removeLegacyLogs,
} from '../src/util/log.js';

/** A realistic pino JSON line with base fields matching initLogger's. */
function baseLine(overrides: Record<string, unknown> = {}): string {
  const t = new Date(2026, 7, 8, 23, 38, 34, 398).getTime();
  return JSON.stringify({
    level: 30,
    time: t,
    pid: process.pid,
    hostname: 'host',
    svc: 'tired-agent-agent',
    name: 'agent',
    version: '0.2.2',
    msg: 'hello',
    ...overrides,
  });
}

test('formatLocalTimeString produces local YYYY-MM-DD HH:mm:ss.SSS', () => {
  const d = new Date(2026, 7, 8, 23, 38, 34, 398);
  assert.equal(formatLocalTimeString(d), '2026-08-08 23:38:34.398');
});

test('localDateString produces local YYYY-MM-DD for file names', () => {
  const d = new Date(2026, 7, 8, 23, 38, 34, 398);
  assert.equal(localDateString(d), '2026-08-08');
});

test('formatPretty renders formatted time, level, [name], key fields, and msg', () => {
  const out = formatPretty(baseLine({ sessionId: 'abc', cmd: 'opencode', pid: 4242 }));
  assert.match(out, /^2026-08-08 23:38:34\.398/);
  assert.ok(out.includes('INFO'), `expected level in: ${out}`);
  assert.ok(out.includes('[agent]'), `expected [agent] in: ${out}`);
  assert.ok(out.includes('sessionId=abc'), `expected sessionId in: ${out}`);
  assert.ok(out.includes('cmd=opencode'), `expected cmd in: ${out}`);
  assert.ok(out.includes('pid=4242'), `expected session pid in: ${out}`);
  assert.ok(out.endsWith('hello'), `expected msg last in: ${out}`);
});

test('formatPretty hides the daemon process pid (base pid) by default', () => {
  // base pid is process.pid → should NOT be rendered as a context field.
  const out = formatPretty(baseLine());
  assert.ok(!out.includes(`pid=${process.pid}`), `base pid leaked: ${out}`);
});

test('formatPretty masks sensitive values and query tokens', () => {
  const out = formatPretty(
    baseLine({
      token: 'SECRET123',
      access_token: 'SECRET2',
      tokenHint: 'abcd****',
      password: 'pw',
      url: 'http://x?access_token=SECRET',
    }),
  );
  assert.ok(!out.includes('SECRET123'), 'raw token leaked');
  assert.ok(!out.includes('SECRET2'), 'raw access_token leaked');
  assert.ok(out.includes('token=***'), `token not masked: ${out}`);
  assert.ok(out.includes('access_token=***'), `access_token not masked: ${out}`);
  assert.ok(out.includes('password=***'), `password not masked: ${out}`);
  // tokenHint is a truncated hint — shown as-is (safe), not masked.
  assert.ok(out.includes('tokenHint=abcd****'), `tokenHint should be shown: ${out}`);
  assert.ok(!out.includes('access_token=SECRET'), 'query token not scrubbed');
});

test('formatPretty marks error level and appends the stack', () => {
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
  assert.ok(out.includes('ERROR'), `expected ERROR in: ${out}`);
  assert.ok(out.includes('err="boom"'), `expected err message in: ${out}`);
  assert.ok(out.includes('at foo (a.ts:1:2)'), `expected stack frame in: ${out}`);
  assert.ok(out.includes('at bar (b.ts:3:4)'), `expected stack frame in: ${out}`);
});

test('formatPretty returns the raw line when JSON cannot be parsed', () => {
  const raw = 'not-json {{{';
  assert.equal(formatPretty(raw), raw);
});

test('formatPretty truncates overly long string values', () => {
  const out = formatPretty(baseLine({ dump: 'x'.repeat(500) }));
  assert.ok(out.length < 300, `expected truncated output, got ${out.length} chars`);
  assert.ok(out.includes('…'), `expected ellipsis marker: ${out}`);
});

test('formatPretty adds ANSI colors when color is true', () => {
  const out = formatPretty(baseLine(), true);
  assert.ok(out.includes('\x1b['), `expected ANSI escape in: ${JSON.stringify(out)}`);
});

test('cleanupOldLogs removes files older than keepDays but keeps recent and non-matching', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logutil-clean-'));
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const old = localDateString(new Date(now - 40 * day));
  const recent = localDateString(new Date(now - 5 * day));
  const today = localDateString(new Date(now));
  writeFileSync(join(dir, `agent-${old}.log`), '');
  writeFileSync(join(dir, `agent-${recent}.log`), '');
  writeFileSync(join(dir, `agent-${recent}.jsonl`), '');
  writeFileSync(join(dir, `agent-${today}.log`), '');
  writeFileSync(join(dir, 'agent.log'), ''); // legacy, no date scheme
  writeFileSync(join(dir, 'other.log'), '');

  cleanupOldLogs(dir, 'agent', 7);

  const files = readdirSync(dir).sort();
  assert.deepEqual(files, [`agent-${recent}.jsonl`, `agent-${recent}.log`, `agent-${today}.log`, 'agent.log', 'other.log'].sort());
  assert.ok(!existsSync(join(dir, `agent-${old}.log`)), 'old dated file should be deleted');
});

test('removeLegacyLogs deletes legacy agent.log and agent.N.log but keeps dated + other names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logutil-legacy-'));
  writeFileSync(join(dir, 'agent.log'), '');
  writeFileSync(join(dir, 'agent.1.log'), '');
  writeFileSync(join(dir, 'agent.5.log'), '');
  writeFileSync(join(dir, 'agent-2026-08-08.log'), '');
  writeFileSync(join(dir, 'manager.log'), '');

  removeLegacyLogs(dir, 'agent');

  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ['agent-2026-08-08.log', 'manager.log']);
});

test('cleanupOldLogs enforces a total-size quota, deleting the oldest files first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logutil-quota-'));
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const d1 = localDateString(new Date(now - 2 * day)); // oldest
  const d2 = localDateString(new Date(now - 1 * day));
  const d3 = localDateString(new Date(now)); // newest
  writeFileSync(join(dir, `agent-${d1}.log`), 'x'.repeat(200));
  writeFileSync(join(dir, `agent-${d2}.log`), 'x'.repeat(400));
  writeFileSync(join(dir, `agent-${d3}.log`), 'x'.repeat(300));

  // total 900B > 500B quota → drop d1 (200B) → 700B still over → drop d2 → 300B ok
  cleanupOldLogs(dir, 'agent', 7, 500);

  assert.deepEqual(readdirSync(dir).sort(), [`agent-${d3}.log`]);
});

test('cleanupOldLogs removes expired files before applying the quota', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logutil-quota-'));
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const dOld = localDateString(new Date(now - 10 * day)); // expired (keepDays=7)
  const dNew = localDateString(new Date(now));
  writeFileSync(join(dir, `agent-${dOld}.log`), 'x'.repeat(1000));
  writeFileSync(join(dir, `agent-${dNew}.log`), 'x'.repeat(400));

  cleanupOldLogs(dir, 'agent', 7, 10000);

  // date cleanup drops dOld; the remaining 400B fits under the quota.
  assert.deepEqual(readdirSync(dir).sort(), [`agent-${dNew}.log`]);
});
