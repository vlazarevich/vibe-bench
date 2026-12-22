import type { FastifyError, FastifyInstance } from 'fastify';
import type { z } from 'zod';
import type { BuildInfo } from '../../../packages/contracts/src/build.ts';
import { protocolMismatch } from '../../../packages/contracts/src/protocol.ts';
import { describeError, logFailure, type FailureLog } from './diagnostics.ts';
import { Conflict, NotFound, UnsupportedProtocol } from './errors.ts';
import { Throttled, Unauthorized } from './features/access.ts';

class InvalidRequest extends Error {
  constructor(readonly issues: { path: PropertyKey[]; message: string }[]) {
    super('Invalid request');
  }
}

/** Validates client input. Schema failures elsewhere concern stored or produced data and are server faults. */
export function parseRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new InvalidRequest(parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })));
}

/** Maps expected errors to client responses. Anything else is logged and answered with a generic 500 and its request ID. */
export function handleErrors(
  app: FastifyInstance,
  { log = logFailure, issues, build }: { log?: FailureLog | undefined; issues: boolean; build?: BuildInfo | undefined },
) {
  app.setErrorHandler<FastifyError | Error>((error, request, reply) => {
    if (error instanceof InvalidRequest)
      return reply.code(400).send({ error: 'Invalid request', ...(issues ? { issues: error.issues } : {}) });
    if (error instanceof Unauthorized) return reply.code(401).send({ error: 'Unauthorized' });
    if (error instanceof Throttled)
      return reply.code(429).header('Retry-After', '900').send({ error: 'Too many login attempts. Try again later.' });
    if (error instanceof Conflict) return reply.code(409).send({ error: error.message });
    if (error instanceof UnsupportedProtocol)
      return reply.code(426).send({ error: protocolMismatch(error.runner, build?.version) });
    if (error instanceof NotFound) return reply.code(404).send({ error: 'Not found' });
    if (error instanceof Error && 'statusCode' in error) {
      if (error.statusCode === 400) return reply.code(400).send({ error: 'Invalid request' });
      if (error.statusCode === 413) return reply.code(413).send({ error: 'Request too large' });
      if (error.statusCode === 415) return reply.code(415).send({ error: 'Unsupported media type' });
    }
    log({
      time: new Date().toISOString(),
      level: 'error',
      event: 'request_failed',
      requestId: request.id,
      method: request.method,
      route: request.routeOptions.url ?? 'unmatched',
      error: describeError(error),
    });
    return reply.code(500).header('X-Request-Id', request.id).send({ error: 'Request failed' });
  });
}
