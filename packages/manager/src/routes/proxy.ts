/**
 * Agent proxy routes.
 *
 * Browser → Manager → Agent. The manager owns the agent's token; the
 * browser only ever talks to the manager and never sees the agent URL.
 *
 *   GET    '/agents/:aid/sessions                → list sessions
 *   POST   /agents/:aid/sessions                → create session
 *   GET    '/agents/:aid/sessions/:sid           → get session metadata
 *   DELETE /agents/:aid/sessions/:sid           → kill/delete session
 *   PATCH  /agents/:aid/sessions/:sid           → update session metadata
 *   POST   /agents/:aid/sessions/:sid/input     → send input
 *   POST   /agents/:aid/sessions/:sid/resize    → resize PTY
 *   GET    '/agents/:aid/sessions/:sid/output    → fetch historical output
 *   GET    '/agents/:aid/sessions/:sid/stream    → SSE live passthrough
 *   GET    '/agents/:aid/directories             → list directory entries (?path=)
 *   GET    '/agents/:aid/directories/shortcuts   → favorites + recent
 *   POST   /agents/:aid/directories/favorites   → add favorite
 *   DELETE /agents/:aid/directories/favorites/:id → remove favorite
 *
 * The agent's token is passed as `?access_token=…` on every forwarded
 * request — that matches what HttpSseTransport does on the client side,
 * so the agent's auth middleware can accept either a Bearer header or
 * the query parameter.
 *
 * The SSE route streams bytes from the agent's response straight to the
 * browser's response — we never buffer the full session output in memory.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Storage } from '../storage.js';
import { log } from '../util/log.js';

/** Build the upstream URL for a non-stream proxy call.
 *  Appends ?access_token= or &access_token= depending on whether the
 *  upstream path already carries query parameters. */
function buildAgentUrl(base: string, path: string, token: string): string {
  const clean = base.replace(/\/+$/, '');
  const sep = path.includes('?') ? '&' : '?';
  return `${clean}${path}${sep}access_token=${encodeURIComponent(token)}`;
}

/** Redact the agent token from a URL before it reaches the logs. */
function sanitizeUrl(u: string): string {
  return u.replace(/([?&])access_token=[^&]*/g, '$1access_token=***');
}

/**
 * Generic JSON proxy: forwards the request body verbatim to the agent,
 * mirrors the status + body back to the browser. Used for the non-stream
 * REST endpoints.
 */
async function proxyJson(
  storage: Storage,
  aid: string | undefined,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  upstreamPath: string,
  body: unknown,
  reply: FastifyReply,
): Promise<unknown> {
  if (!aid) {
    return reply.code(400).send({ error: 'missing aid' });
  }
  const agent = storage.getAgent(aid);
  if (!agent) {
    return reply.code(404).send({
      error: { code: 'not_found', message: 'agent not found' },
    });
  }

  const url = buildAgentUrl(agent.baseUrl, upstreamPath, agent.token);
  const init: RequestInit = { method };
  if (method === 'POST' || method === 'PATCH') {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body ?? {});
  }

  let agentRes: Response;
  try {
    agentRes = await fetch(url, init);
  } catch (err) {
    log.error({ err, aid, upstream: sanitizeUrl(url) }, 'proxy: upstream fetch failed');
    return reply.code(502).send({
      error: { code: 'upstream_unreachable', message: (err as Error).message },
    });
  }

  reply.code(agentRes.status);
  if (agentRes.status === 204) return reply.send();

  const text = await agentRes.text();
  reply.header('Content-Type', agentRes.headers.get('content-type') ?? 'application/json');
  try {
    return reply.send(JSON.parse(text));
  } catch {
    return reply.send(text);
  }
}

export function registerProxyRoutes(app: FastifyInstance, storage: Storage): void {
  // ── List / create sessions ────────────────────────────────────────────
  app.get<{ Params: { aid: string } }>('/agents/:aid/sessions', async (req, reply) => {
    return proxyJson(storage, req.params.aid, 'GET', '/api/v1/sessions', undefined, reply);
  });

  app.post<{ Params: { aid: string } }>('/agents/:aid/sessions', async (req, reply) => {
    return proxyJson(storage, req.params.aid, 'POST', '/api/v1/sessions', req.body, reply);
  });

  // ── Single-session operations ──────────────────────────────────────────
  app.get<{ Params: { aid: string; sid: string } }>(
    '/agents/:aid/sessions/:sid',
    async (req, reply) => {
      return proxyJson(
        storage,
        req.params.aid,
        'GET',
        `/api/v1/sessions/${encodeURIComponent(req.params.sid)}`,
        undefined,
        reply,
      );
    },
  );

  app.delete<{ Params: { aid: string; sid: string } }>(
    '/agents/:aid/sessions/:sid',
    async (req, reply) => {
      return proxyJson(
        storage,
        req.params.aid,
        'DELETE',
        `/api/v1/sessions/${encodeURIComponent(req.params.sid)}`,
        undefined,
        reply,
      );
    },
  );

  // ── Update session metadata ─────────────────────────────────────────
  app.patch<{ Params: { aid: string; sid: string } }>(
    '/agents/:aid/sessions/:sid',
    async (req, reply) => {
      return proxyJson(
        storage,
        req.params.aid,
        'PATCH',
        `/api/v1/sessions/${encodeURIComponent(req.params.sid)}`,
        req.body,
        reply,
      );
    },
  );

  // ── Prune stale sessions ───────────────────────────────────────────
  app.delete<{ Params: { aid: string } }>(
    '/agents/:aid/sessions/prune',
    async (req, reply) => {
      const queryString = req.url.split('?')[1] ?? '';
      const upstreamPath = `/api/v1/sessions/prune${queryString ? `?${queryString}` : ''}`;
      return proxyJson(storage, req.params.aid, 'DELETE', upstreamPath, undefined, reply);
    },
  );

  app.post<{ Params: { aid: string; sid: string } }>(
    '/agents/:aid/sessions/:sid/input',
    async (req, reply) => {
      return proxyJson(
        storage,
        req.params.aid,
        'POST',
        `/api/v1/sessions/${encodeURIComponent(req.params.sid)}/input`,
        req.body,
        reply,
      );
    },
  );

  app.post<{ Params: { aid: string; sid: string } }>(
    '/agents/:aid/sessions/:sid/resize',
    async (req, reply) => {
      return proxyJson(
        storage,
        req.params.aid,
        'POST',
        `/api/v1/sessions/${encodeURIComponent(req.params.sid)}/resize`,
        req.body,
        reply,
      );
    },
  );

  app.get<{ Params: { aid: string; sid: string } }>(
    '/agents/:aid/sessions/:sid/output',
    async (req, reply) => {
      // Preserve any query params the browser sent (e.g. ?from=…).
      const queryString = req.url.split('?')[1] ?? '';
      const upstreamPath = `/api/v1/sessions/${encodeURIComponent(req.params.sid)}/output${
        queryString ? `?${queryString}` : ''
      }`;
      return proxyJson(storage, req.params.aid, 'GET', upstreamPath, undefined, reply);
    },
  );

  // ── SSE stream — long-lived passthrough ────────────────────────────────
  // We deliberately bypass Fastify's JSON serialization here: the response
  // is text/event-stream and we want zero buffering between the agent and
  // the browser. The agent's auth token rides along in the URL, matching
  // what HttpSseTransport does on the client side.
  app.get<{ Params: { aid: string; sid: string }; Querystring: { from?: string } }>(
    '/agents/:aid/sessions/:sid/stream',
    async (req: FastifyRequest<{ Params: { aid: string; sid: string }; Querystring: { from?: string } }>, reply: FastifyReply) => {
      const { aid, sid } = req.params;
      const agent = storage.getAgent(aid);
      if (!agent) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'agent not found' },
        });
      }

      // Forward the client's replay offset. Without this the agent defaults to
      // from=0 and re-replays the entire log on every SSE connect — which,
      // combined with the client's initial fetchOutput(0), renders history
      // twice (duplicate chat bubbles).
      const fromParam = req.query.from != null
        ? `&from=${encodeURIComponent(String(req.query.from))}`
        : '';
      const url = `${agent.baseUrl.replace(/\/+$/, '')}/api/v1/sessions/${encodeURIComponent(sid)}/stream?access_token=${encodeURIComponent(agent.token)}${fromParam}`;

      let agentRes: Response;
      try {
        agentRes = await fetch(url);
      } catch (err) {
        log.error({ err, aid, sid }, 'proxy: SSE upstream fetch failed');
        return reply.code(502).send({
          error: { code: 'upstream_unreachable', message: (err as Error).message },
        });
      }

      if (!agentRes.ok) {
        // Mirror non-2xx upstream so the browser's EventSource sees the
        // real status (e.g. 404 for unknown session) instead of 502.
        const text = await agentRes.text();
        reply.code(agentRes.status);
        reply.header('Content-Type', agentRes.headers.get('content-type') ?? 'application/json');
        return reply.send(text);
      }

      if (!agentRes.body) {
        reply.code(204).send();
        return;
      }

      // Switch to raw mode: write SSE headers manually and stream chunks.
      reply.raw.writeHead(agentRes.status, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        // Disable nginx-style buffering if behind a reverse proxy.
        'X-Accel-Buffering': 'no',
        // CORS — Agent -> Manager proxy. The browser's EventSource reads this
        // header. Without it the client-side fetch will fail on cross-origin
        // pages (e.g. the vite dev server on :5173 → Manager on :8443).
        'Access-Control-Allow-Origin': '*',
      });

      const reader = agentRes.body.getReader();
      let closed = false;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        try { reader.cancel(); } catch { /* ignore */ }
        try { reply.raw.end(); } catch { /* ignore */ }
      };

      // If the browser disconnects, stop pulling from the agent.
      req.raw.on('close', cleanup);

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!reply.raw.write(Buffer.from(value))) {
            // Respect backpressure from the browser.
            await new Promise<void>((resolve) => reply.raw.once('drain', resolve));
          }
        }
      } catch (err) {
        log.warn({ err, aid, sid }, 'proxy: SSE pump error');
      } finally {
        cleanup();
      }

      // Tell Fastify we handled the response ourselves.
      return reply;
    },
  );

  // ── Agent log viewer proxy ────────────────────────────────────────────
  // GET /agents/:aid/logs → forwards to the agent's /api/v1/logs with the
  // agent token in the Authorization header (never in the URL), so it can't
  // leak into request logs or the browser.
  app.get<{ Params: { aid: string }; Querystring: Record<string, string> }>(
    '/agents/:aid/logs',
    async (req, reply) => {
      const { aid } = req.params;
      const agent = storage.getAgent(aid);
      if (!agent) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'agent not found' },
        });
      }

      // Forward the viewer's filter params but never credentials.
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(req.query ?? {})) {
        if (k === 'access_token' || k === 'token') continue;
        params.set(k, String(v));
      }
      const url = `${agent.baseUrl.replace(/\/+$/, '')}/api/v1/logs${params.size > 0 ? `?${params.toString()}` : ''}`;

      let res: Response;
      try {
        res = await fetch(url, {
          headers: { Authorization: `Bearer ${agent.token}`, Accept: 'application/json' },
        });
      } catch (err) {
        log.error({ err, aid, upstream: sanitizeUrl(url) }, 'proxy: agent logs fetch failed');
        return reply.code(502).send({
          error: { code: 'upstream_unreachable', message: (err as Error).message },
        });
      }

      const text = await res.text();
      reply.code(res.status);
      reply.header('Content-Type', res.headers.get('content-type') ?? 'application/json');
      try {
        return reply.send(JSON.parse(text));
      } catch {
        return reply.send(text);
      }
    },
  );

  // ── Directory browser ─────────────────────────────────────────────────
  // Order matters: the fixed `/shortcuts` and `/favorites` paths must be
  // registered BEFORE the parameterized `:id` delete route so find-my-way
  // never tries to interpret "shortcuts"/"favorites" as a favorite id.
  // We also register `/shortcuts` before the parametrized `:aid/directories`
  // listing route as a defensive measure — see task-4 brief.
  app.get<{ Params: { aid: string } }>(
    '/agents/:aid/directories/shortcuts',
    async (req, reply) =>
      proxyJson(storage, req.params.aid, 'GET', '/api/v1/directories/shortcuts', undefined, reply),
  );

  app.get<{ Params: { aid: string }; Querystring: { path?: string } }>(
    '/agents/:aid/directories/claude-projects',
    async (req, reply) => {
      const qs = req.query.path
        ? `?path=${encodeURIComponent(req.query.path)}`
        : '';
      return proxyJson(
        storage,
        req.params.aid,
        'GET',
        `/api/v1/directories/claude-projects${qs}`,
        undefined,
        reply,
      );
    },
  );

  app.get<{ Params: { aid: string } }>(
    '/agents/:aid/directories',
    async (req, reply) => {
      // Preserve any query params the browser sent (e.g. ?path=…) so the
      // upstream `/api/v1/directories` listing can be paged/filtered. Fastify
      // has already parsed req.query; we re-encode it via req.url to avoid
      // losing repeated or unknown keys.
      const queryString = req.url.split('?')[1] ?? '';
      const upstreamPath = `/api/v1/directories${queryString ? `?${queryString}` : ''}`;
      return proxyJson(storage, req.params.aid, 'GET', upstreamPath, undefined, reply);
    },
  );

  app.post<{ Params: { aid: string } }>(
    '/agents/:aid/directories/favorites',
    async (req, reply) =>
      proxyJson(storage, req.params.aid, 'POST', '/api/v1/directories/favorites', req.body, reply),
  );

  app.delete<{ Params: { aid: string; id: string } }>(
    '/agents/:aid/directories/favorites/:id',
    async (req, reply) =>
      proxyJson(
        storage,
        req.params.aid,
        'DELETE',
        `/api/v1/directories/favorites/${encodeURIComponent(req.params.id)}`,
        undefined,
        reply,
      ),
  );
}