import pg from 'pg';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';

function deriveAuthRedisUrl(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    parsed.pathname = '/2';
    return parsed.toString();
  } catch {
    return baseUrl;
  }
}

export const db = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

// DB 0 — BullMQ jobs / cache backendC
export const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
  connectTimeout: 5_000,
});

// DB 2 — Kontrolli i revokimit te JWT (e ndare me authC)
export const authRedis = new Redis(env.AUTH_REDIS_URL ?? deriveAuthRedisUrl(env.REDIS_URL), {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
  connectTimeout: 3_000,
});
