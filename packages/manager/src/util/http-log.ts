/**
 * Fastify HTTP request logging hooks.
 *
 * Mirrors the agent package's http-log module so both daemons emit the same
 * `HTTP request` line shape. Logs one structured line per non-health, non-SSE,
 * non-static request: method, url (sensitive query keys masked), status,
 * duration, success, and the proxied agent id.
 *
 * Registered before the auth hook so rejected requests are timed + logged too.
 */

import type { FastifyInstance } from 'fastify';
import { log } from './log.js';

export interface HttpLogOptions {
  /** Route param key carrying the session id (agent: 'id'). */
  sessionParam?: string;
  /** Route param key carrying the agent id (manager proxy: 'aid'). */
  agentParam?: string;
  /** URL path prefixes to skip entirely (e.g. SPA static assets). */
  skipPrefixes?: string[];
}

const SENSITIVE_KEY_RE = /token|secret|password|credential/i;
const SENSITIVE_VALUE_RE = /([?&])(access_token|token|sessionToken|refreshToken|password|secret|credential)=[^&\s]*/gi;

/** Mask sensitive query parameters (token, access_token, …) before logging. */
export function maskQuery(pathWithQuery: string): string {
  const [path, qs] = pathWithQuery.split('?');
  if (!qs) return pathWithQuery;
  const clean = new URLSearchParams(qs);
  for (const k of Array.from(clean.keys())) {
    if (SENSITIVE_KEY_RE.test(k)) {
      clean.set(k, '***');
      continue;
    }
    // Defense-in-depth: redact `key=value` token substrings embedded inside
    // otherwise-innocent values (URLSearchParams.get decodes, so this works).
    const v = clean.get(k) ?? '';
    if (SENSITIVE_KEY_RE.test(v)) {
      clean.set(k, v.replace(SENSITIVE_VALUE_RE, '$1$2=***'));
    }
  }
  return `${path}?${clean.toString()}`;
}

const reqStarts = new WeakMap<object, number>();

function isSkipped(req: { method: string; url: string }, skipPrefixes: string[]): boolean {
  const path = (req.url ?? '').split('?')[0] ?? '';
  if (path === '/health' || req.method === 'OPTIONS') return true;
  if (path.endsWith('/stream')) return true; // SSE logs its own lifecycle
  if (path.endsWith('/logs')) return true; // log-viewer reads poll frequently
  return skipPrefixes.some((p) => path.startsWith(p));
}

export function registerRequestLogging(app: FastifyInstance, opts: HttpLogOptions = {}): void {
  const skipPrefixes = opts.skipPrefixes ?? [];

  app.addHook('onRequest', async (req) => {
    if (isSkipped(req, skipPrefixes)) return;
    // Note: req.params is NOT populated here (routing hasn't happened) —
    // only record the start time.
    reqStarts.set(req, Date.now());
  });

  app.addHook('onResponse', async (req, reply) => {
    if (isSkipped(req, skipPrefixes)) return;
    const durationMs = Date.now() - (reqStarts.get(req) ?? Date.now());
    const status = reply.statusCode;
    const path = (req.url ?? '').split('?')[0] ?? '';
    const params = (req.params ?? {}) as Record<string, string>;

    let sessionId: string | undefined;
    if (opts.sessionParam) sessionId = params[opts.sessionParam];
    sessionId = sessionId ?? path.match(/\/sessions\/([^/]+)/)?.[1];

    let agentId: string | undefined;
    if (opts.agentParam) agentId = params[opts.agentParam];
    agentId = agentId ?? path.match(/\/agents\/([^/]+)/)?.[1];

    const fields: Record<string, unknown> = {
      method: req.method,
      url: maskQuery(req.url ?? ''),
      status,
      durationMs,
      success: status < 400,
      ip: req.ip,
    };
    if (sessionId) fields.sessionId = sessionId;
    if (agentId) fields.agentId = agentId;

    if (status >= 400) log.warn(fields, 'HTTP request');
    else log.info(fields, 'HTTP request');
  });
}
