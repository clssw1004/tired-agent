/**
 * Fastify inject smoke tests for HTTP request logging + auth rejection logs.
 *
 * These pin the wire contract the log viewer (Phase 3) consumes: every API
 * request produces a structured `HTTP request` line with method/url/status/
 * duration, and rejected auth produces an explicit `auth: ...` warning.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

import { createApp } from '../src/app.js';
import { createFileStorage } from '../src/session/storage.js';
import type { Storage } from '../src/session/storage.js';
import { SessionManager } from '../src/session/manager.js';
import { createDirectoryService } from '../src/directory/service.js';
import type { DirectoryService } from '../src/directory/types.js';
import { createDirectoryStore } from '../src/directory/store.js';
import type { DirectoryStore } from '../src/directory/types.js';
import { initLogger } from '../src/util/log.js';
import type { ServerConfig } from '../src/config.js';

async function buildApp(logDir: string): Promise<{
  app: FastifyInstance;
  storage: Storage;
  close: () => Promise<void>;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), 'tired-agent-httplog-'));
  const home = await mkdtemp(join(tmpdir(), 'tired-agent-httplog-home-'));
  const storage = createFileStorage(dataDir);
  await storage.init();
  const store = createDirectoryStore(dataDir);
  await store.init();
  const service = createDirectoryService(home);
  const manager = new SessionManager(storage, store);
  const cfg: ServerConfig = {
    port: 0,
    host: '127.0.0.1',
    token: 'test-token',
    dataDir,
    logDir,
    logLevel: 'info',
    logKeepDays: 30,
    logConsole: false,
    sseFormat: 'base64',
    sseDebugLog: false,
    name: 'test-agent',
    registerString: null,
  };
  const app = await createApp(cfg, storage, manager, service, store);
  const close = async () => {
    await app.close();
    await storage.close();
  };
  return { app, storage, close };
}

/** Parse every structured log line the agent wrote into logDir. */
async function readEntries(logDir: string): Promise<Record<string, unknown>[]> {
  const files = (await readdir(logDir)).filter((f) => f.startsWith('agent-') && f.endsWith('.jsonl'));
  const out: Record<string, unknown>[] = [];
  for (const f of files) {
    const text = await readFile(join(logDir, f), 'utf-8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* skip corrupt lines */
      }
    }
  }
  return out;
}

test('request logging: successful API call emits an HTTP request info line', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'tired-agent-httplog-dir-'));
  initLogger({ logDir, level: 'info', name: 'agent' });
  const { app, close } = await buildApp(logDir);
  try {
    const res = await app.inject({ method: 'GET', url: '/api/v1/sessions', headers: { authorization: 'Bearer test-token' } });
    assert.equal(res.statusCode, 200);

    const entries = await readEntries(logDir);
    const reqLine = entries.find((e) => e.msg === 'HTTP request' && e.url === '/api/v1/sessions');
    assert.ok(reqLine, `expected HTTP request line, got: ${JSON.stringify(entries)}`);
    assert.equal(reqLine.method, 'GET');
    assert.equal(reqLine.status, 200);
    assert.equal(reqLine.success, true);
    assert.equal(typeof reqLine.durationMs, 'number');
  } finally {
    await close();
    initLogger({ level: 'silent', name: 'agent' });
  }
});

test('request logging: bad token emits an HTTP 401 line plus an auth warning', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'tired-agent-httplog-dir-'));
  initLogger({ logDir, level: 'info', name: 'agent' });
  const { app, close } = await buildApp(logDir);
  try {
    const res = await app.inject({ method: 'GET', url: '/api/v1/sessions', headers: { authorization: 'Bearer wrong-token' } });
    assert.equal(res.statusCode, 401);

    const entries = await readEntries(logDir);
    const reqLine = entries.find((e) => e.msg === 'HTTP request' && e.url === '/api/v1/sessions');
    assert.ok(reqLine, `expected HTTP request line for 401, got: ${JSON.stringify(entries)}`);
    assert.equal(reqLine.status, 401);
    const authLine = entries.find((e) => typeof e.msg === 'string' && e.msg.startsWith('auth:'));
    assert.ok(authLine, `expected an auth: warning, got: ${JSON.stringify(entries)}`);
  } finally {
    await close();
    initLogger({ level: 'silent', name: 'agent' });
  }
});

test('request logging: /health is skipped', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'tired-agent-httplog-dir-'));
  initLogger({ logDir, level: 'info', name: 'agent' });
  const { app, close } = await buildApp(logDir);
  try {
    const res = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(res.statusCode, 200);

    const entries = await readEntries(logDir);
    const healthLines = entries.filter((e) => e.msg === 'HTTP request' && String(e.url).includes('/health'));
    assert.equal(healthLines.length, 0, `expected no /health request line, got: ${JSON.stringify(entries)}`);
  } finally {
    await close();
    initLogger({ level: 'silent', name: 'agent' });
  }
});

test('logs route: GET /api/v1/logs returns the structured entries', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'tired-agent-httplog-dir-'));
  initLogger({ logDir, level: 'info', name: 'agent' });
  const { app, close } = await buildApp(logDir);
  try {
    // Trigger a couple of request-log lines, then read them back via the route.
    await app.inject({ method: 'GET', url: '/api/v1/sessions', headers: { authorization: 'Bearer test-token' } });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/logs?limit=10',
      headers: { authorization: 'Bearer test-token' },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.entries));
    assert.ok(body.entries.length >= 1, 'expected at least one log entry');
    const reqLine = body.entries.find((e: { msg?: string }) => e.msg === 'HTTP request');
    assert.ok(reqLine, 'expected an HTTP request entry via the logs route');
    assert.equal(reqLine.method, 'GET');
    assert.equal(reqLine.url, '/api/v1/sessions');
  } finally {
    await close();
    initLogger({ level: 'silent', name: 'agent' });
  }
});
