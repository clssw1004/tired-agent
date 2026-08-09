/**
 * Log viewer API — serves the agent's own structured logs (`.jsonl`).
 *
 * GET /api/v1/logs?date&level&q&since&limit&offset
 *
 * Auth: inherited from the agent's global Bearer-token auth (registered
 * under API_PREFIX). The manager proxies this endpoint server-side with the
 * agent's token so the browser never sees agent credentials.
 */

import type { FastifyInstance } from 'fastify';
import type { ServerConfig } from '../config.js';
import { readLogs, type LogQuery } from '../util/log-reader.js';

const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function registerLogsRoutes(app: FastifyInstance, cfg: Pick<ServerConfig, 'logDir'>): void {
  app.get<{ Querystring: Record<string, string | undefined> }>('/logs', async (req, reply) => {
    const qs = req.query ?? {};
    const q: LogQuery = {};

    if (typeof qs.date === 'string' && DATE_RE.test(qs.date)) q.date = qs.date;
    if (typeof qs.level === 'string' && LEVELS.includes(qs.level)) q.level = qs.level;
    if (typeof qs.q === 'string' && qs.q.length > 0) q.q = qs.q.slice(0, 500);

    const since = Number(qs.since);
    if (Number.isFinite(since) && since >= 0) q.since = Math.floor(since);
    const limit = Number(qs.limit);
    if (Number.isFinite(limit) && limit > 0) q.limit = Math.floor(limit);
    const offset = Number(qs.offset);
    if (Number.isFinite(offset) && offset >= 0) q.offset = Math.floor(offset);

    return reply.code(200).send(readLogs({ logDir: cfg.logDir, name: 'agent', q }));
  });
}
