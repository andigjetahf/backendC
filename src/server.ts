import crypto from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { env } from './config/env.js';
import { authRedis, db, redis } from './lib/clients.js';
import { registerErrorHandler } from './plugins/error-handler.js';
import { healthRoutes } from './routes/health.js';
import { coreRoutes } from './routes/core.js';

async function buildServer() {
  const app = Fastify({
    logger: { level: env.LOG_LEVEL },
    trustProxy: true,
    genReqId: (req) => {
      const existing = req.headers['x-request-id'];
      return typeof existing === 'string' && existing.length > 0
        ? existing
        : crypto.randomUUID();
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: env.CORS_ORIGIN, credentials: true });
  await app.register(cookie);

  if (env.ENABLE_SWAGGER) {
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'School Clubs — backendC Core API',
          version: '0.1.0',
          description: 'Core settings, notifications, reports, global audit logs, and backup reporting.',
        },
      },
      transform: jsonSchemaTransform,
    });
    await app.register(swaggerUi, { routePrefix: '/docs' });
  }

  registerErrorHandler(app);
  await app.register(healthRoutes);
  await app.register(coreRoutes);

  app.addHook('onClose', async () => {
    await Promise.allSettled([db.end(), redis.quit(), authRedis.quit()]);
  });

  return app;
}

const server = await buildServer();
await server.listen({ host: env.HOST, port: env.PORT });
