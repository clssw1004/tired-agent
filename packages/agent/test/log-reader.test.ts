/**
 * Unit tests for the structured-log reader (the JSONL side of the
 * dual-write logger). The log viewer (web/mobile) consumes this via the API.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readLogs } from '../src/util/log-reader.js';
import { localDateString } from '../src/util/log.js';

function today(): string {
  return localDateString(new Date());
}

/** Build a pino-style jsonl line with an explicit time + msg. */
function line(time: number, level: number, msg: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ level, time, pid: 1, hostname: 'h', msg, ...extra });
}

test('reads today\'s entries, newest first, with mapped fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logreader-'));
  const now = Date.now();
  writeFileSync(join(dir, `agent-${today()}.jsonl`), [
    line(now - 3000, 30, 'older'),
    line(now - 1000, 30, 'newer'),
    line(now - 2000, 40, 'middle'),
  ].join('\n'));

  const page = readLogs({ logDir: dir, name: 'agent', q: {} });
  assert.equal(page.entries.length, 3);
  // newest first
  assert.equal(page.entries[0].msg, 'newer');
  assert.equal(page.entries[1].msg, 'middle');
  assert.equal(page.entries[2].msg, 'older');
  assert.ok(page.entries.every((e) => typeof e.time === 'number'));
  assert.ok(page.entries.every((e) => typeof e.level === 'number'));
  assert.equal(page.entries[1].levelLabel, 'WARN');
  assert.equal(page.nextOffset, null);
});

test('filters by minimum level', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logreader-'));
  const now = Date.now();
  writeFileSync(join(dir, `agent-${today()}.jsonl`), [
    line(now, 30, 'info line'),
    line(now, 40, 'warn line'),
    line(now, 50, 'error line'),
  ].join('\n'));

  const page = readLogs({ logDir: dir, name: 'agent', q: { level: 'warn' } });
  assert.deepEqual(page.entries.map((e) => e.levelLabel).sort(), ['ERROR', 'WARN']);
});

test('filters by q substring (case-insensitive) on the serialized entry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logreader-'));
  const now = Date.now();
  writeFileSync(join(dir, `agent-${today()}.jsonl`), [
    line(now, 30, 'session created', { sessionId: 'abc' }),
    line(now, 30, 'HTTP request'),
  ].join('\n'));

  const page = readLogs({ logDir: dir, name: 'agent', q: { q: 'SESSION' } });
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].sessionId, 'abc');
});

test('filters by since (epoch ms)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logreader-'));
  const now = Date.now();
  writeFileSync(join(dir, `agent-${today()}.jsonl`), [
    line(now - 5000, 30, 'old'),
    line(now - 1000, 30, 'new'),
  ].join('\n'));

  const page = readLogs({ logDir: dir, name: 'agent', q: { since: now - 2000 } });
  assert.deepEqual(page.entries.map((e) => e.msg), ['new']);
});

test('paginates with offset/limit and reports nextOffset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logreader-'));
  const now = Date.now();
  const msgs = ['a', 'b', 'c', 'd', 'e'];
  writeFileSync(join(dir, `agent-${today()}.jsonl`), msgs.map((m, i) => line(now - i * 1000, 30, m)).join('\n'));

  const first = readLogs({ logDir: dir, name: 'agent', q: { limit: 2, offset: 0 } });
  assert.deepEqual(first.entries.map((e) => e.msg), ['a', 'b']);
  assert.equal(first.nextOffset, 2);

  const second = readLogs({ logDir: dir, name: 'agent', q: { limit: 2, offset: 2 } });
  assert.deepEqual(second.entries.map((e) => e.msg), ['c', 'd']);
  assert.equal(second.nextOffset, 4);

  const last = readLogs({ logDir: dir, name: 'agent', q: { limit: 2, offset: 4 } });
  assert.deepEqual(last.entries.map((e) => e.msg), ['e']);
  assert.equal(last.nextOffset, null);
});

test('merges split-suffix files for the same date', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logreader-'));
  const now = Date.now();
  writeFileSync(join(dir, `agent-${today()}.jsonl`), line(now - 2000, 30, 'base'));
  writeFileSync(join(dir, `agent-${today()}.1.jsonl`), line(now - 1000, 30, 'split'));

  const page = readLogs({ logDir: dir, name: 'agent', q: {} });
  assert.deepEqual(page.entries.map((e) => e.msg).sort(), ['base', 'split']);
});

test('skips corrupt lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logreader-'));
  const now = Date.now();
  writeFileSync(join(dir, `agent-${today()}.jsonl`), `${line(now, 30, 'good')}\nthis is not json\n`);

  const page = readLogs({ logDir: dir, name: 'agent', q: {} });
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].msg, 'good');
});

test('reads a specific past date and ignores other days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logreader-'));
  const now = Date.now();
  writeFileSync(join(dir, `agent-2026-01-01.jsonl`), line(now, 30, 'past'));
  writeFileSync(join(dir, `agent-${today()}.jsonl`), line(now, 30, 'today'));

  const past = readLogs({ logDir: dir, name: 'agent', q: { date: '2026-01-01' } });
  assert.deepEqual(past.entries.map((e) => e.msg), ['past']);
});

test('returns empty entries when no file exists for the date', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tired-agent-logreader-'));
  const page = readLogs({ logDir: dir, name: 'agent', q: { date: '2020-01-01' } });
  assert.equal(page.entries.length, 0);
  assert.equal(page.nextOffset, null);
});
