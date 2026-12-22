import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import type pg from 'pg';
import type { BuildInfo } from '../../../packages/contracts/src/build.ts';
import type { FailureLog } from './diagnostics.ts';
import { handleErrors } from './http-errors.ts';
import { registerWorkerRoutes } from './worker-routes.ts';

export function createWorkerApp({ pool, log, build }: { pool: pg.Pool; log?: FailureLog; build?: BuildInfo }) {
  const app = Fastify({ logger: false, genReqId: () => randomUUID(), bodyLimit: 32_000 });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (
      request.headers.origin ||
      request.headers['sec-fetch-site'] ||
      request.headers['sec-fetch-dest'] ||
      request.headers['sec-fetch-user']
    )
      return reply.code(403).send({ error: 'Worker requests only' });
  });
  handleErrors(app, { log, issues: false, build });
  registerWorkerRoutes(app, pool);
  return app;
}
