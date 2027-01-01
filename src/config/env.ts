import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  CORS_ORIGIN: z.string().default('https://klubet.harryfultz.local'),
  ENABLE_SWAGGER: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),

  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  AUTH_REDIS_URL: z.string().optional(),

  AUTH_JWKS_URL: z.string().url().default('http://192.168.200.42:4001/.well-known/jwks.json'),
  JWT_ISSUER: z.string().default('https://klubet.harryfultz.local/auth'),
  JWT_AUDIENCE: z.string().default('school-clubs-platform'),

  ROUTEC_INTERNAL_URL: z.string().url().default('http://192.168.200.43:4002'),
  CLUBC_INTERNAL_URL: z.string().url().default('http://192.168.200.45:4003'),
  AUTHC_INTERNAL_URL: z.string().url().default('http://192.168.200.42:4001'),
  INTERNAL_FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),
  INTERNAL_SERVICE_TOKEN: z.string().min(16),
  ADMIN_ALERT_USER_IDS: z.string().default(''),

  SMTP_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  SMTP_HOST: z.string().default('smtp.harryfultz.local'),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  SMTP_USER: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  SMTP_FROM: z.string().default('klubet@harryfultz.local'),
});

export type Env = z.infer<typeof envSchema>;
export const env: Env = envSchema.parse(process.env);
