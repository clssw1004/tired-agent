/**
 * Unit tests for the manager's structured-log reader (mirror of the agent
 * package). The manager's `/api/v1/manager/logs` endpoint consumes this.
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readLogs } from './util/log-reader.js';
import { localDateString } from './util/log.js';

function today(): string {
  return localDateString(new Date());
}

function line(time: number, level: number, msg: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ level, time, pid: 1, hostname: 'h', msg, ...extra });
}

describe('log reader', () => {
  it('reads today\'s entries newest-first with mapped fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tired-mgr-logreader-'));
    const now = Date.now();
    writeFileSync(join(dir, `manager-${today()}.jsonl`), [
      line(now - 3000, 30, 'older'),
      line(now - 1000, 30, 'newer'),
      line(now - 2000, 40, 'middle'),
    ].join('\n'));

    const page = readLogs({ logDir: dir, name: 'manager', q: {} });
    expect(page.entries.map((e) => e.msg)).toEqual(['newer', 'middle', 'older']);
    expect(page.entries[1]!.levelLabel).toBe('WARN');
    expect(page.nextOffset).toBeNull();
  });

  it('filters by minimum level, keyword, and since', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tired-mgr-logreader-'));
    const now = Date.now();
    writeFileSync(join(dir, `manager-${today()}.jsonl`), [
      line(now - 5000, 30, 'info line'),
      line(now - 4000, 40, 'warn line'),
      line(now - 3000, 50, 'error line', { agentId: 'ag1' }),
    ].join('\n'));

    expect(readLogs({ logDir: dir, name: 'manager', q: { level: 'warn' } }).entries.map((e) => e.levelLabel)).toEqual(['ERROR', 'WARN']);
    expect(readLogs({ logDir: dir, name: 'manager', q: { q: 'AG1' } }).entries.map((e) => e.agentId)).toEqual(['ag1']);
    expect(readLogs({ logDir: dir, name: 'manager', q: { since: now - 4500 } }).entries.map((e) => e.msg)).toEqual(['error line', 'warn line']);
  });

  it('paginates with offset/limit and reports nextOffset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tired-mgr-logreader-'));
    const now = Date.now();
    writeFileSync(join(dir, `manager-${today()}.jsonl`), ['a', 'b', 'c'].map((m, i) => line(now - i * 1000, 30, m)).join('\n'));

    const first = readLogs({ logDir: dir, name: 'manager', q: { limit: 2, offset: 0 } });
    expect(first.entries.map((e) => e.msg)).toEqual(['a', 'b']);
    expect(first.nextOffset).toBe(2);

    const last = readLogs({ logDir: dir, name: 'manager', q: { limit: 2, offset: 2 } });
    expect(last.entries.map((e) => e.msg)).toEqual(['c']);
    expect(last.nextOffset).toBeNull();
  });

  it('merges split-suffix files and skips corrupt lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tired-mgr-logreader-'));
    const now = Date.now();
    writeFileSync(join(dir, `manager-${today()}.jsonl`), `${line(now - 2000, 30, 'base')}\nnot json\n`);
    writeFileSync(join(dir, `manager-${today()}.1.jsonl`), line(now - 1000, 30, 'split'));

    const page = readLogs({ logDir: dir, name: 'manager', q: {} });
    expect(page.entries.map((e) => e.msg).sort()).toEqual(['base', 'split']);
  });
});
