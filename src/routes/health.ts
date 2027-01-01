import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authRedis, db, redis } from '../lib/clients.js';

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/healthz',
    {
      schema: {
        tags: ['Health'],
        summary: 'Liveness probe',
        response: {
          200: z.object({ status: z.literal('ok'), service: z.literal('backendC') }),
        },
      },
    },
    async () => ({ status: 'ok' as const, service: 'backendC' as const }),
  );

  app.get('/readyz', { schema: { tags: ['Health'], summary: 'Readiness probe (DB, Redis DB 0 & DB 2)' } }, async (_req, reply) => {
    const checks: Record<string, { ok: boolean; error?: string }> = {};

    try {
      await db.query('SELECT 1');
      checks.postgres = { ok: true };
    } catch (err) {
      checks.postgres = { ok: false, error: err instanceof Error ? err.message : 'DB error' };
    }

    try {
      if (redis.status === 'wait') {
        await redis.connect();
      }
      checks.redis_jobs = { ok: (await redis.ping()) === 'PONG' };
    } catch (err) {
      checks.redis_jobs = { ok: false, error: err instanceof Error ? err.message : 'Redis DB 0 error' };
    }

    try {
      if (authRedis.status === 'wait') {
        await authRedis.connect();
      }
      checks.redis_auth = { ok: (await authRedis.ping()) === 'PONG' };
    } catch (err) {
      checks.redis_auth = { ok: false, error: err instanceof Error ? err.message : 'Redis DB 2 error' };
    }

    const allOk = Object.values(checks).every((c) => c.ok);
    return reply.code(allOk ? 200 : 503).send({
      status: allOk ? 'ready' : 'degraded',
      service: 'backendC',
      checks,
    });
  });
}
