import { modelCatalog } from './features/model-catalog.ts';
import { readResults } from './features/results.ts';
import { ResultsQuery } from '../../../packages/contracts/src/results.ts';
import { registerGradingViewer } from './features/grading-viewer-routes.ts';
import { registerArtifactViewer, registerPreviewFiles } from './features/artifact-viewer-routes.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import type pg from 'pg';
import { z } from 'zod';
import { ConfigureRun, CreateConfiguredRun, ConfiguredRunId } from '../../../packages/contracts/src/configured-runs.ts';
import { ApiUrl, CreateEnrollment } from '../../../packages/contracts/src/access.ts';
import { initializeAccess, createEnrollment, revokeRuntime, runtimeAccess } from './features/access.ts';
import { registerWorkerRoutes } from './worker-routes.ts';
import {
  previewRun,
  createConfiguredRun,
  listConfiguredRuns,
  readConfiguredRun,
  readArtifact,
  dashboardRuns,
  cancelRun,
} from './features/configured-runs.ts';
import { RuntimeId } from '../../../packages/contracts/src/runtime.ts';
import { listRuntimes, dashboardRuntimes, deleteRuntime } from './features/runtimes.ts';
import {
  BlindGradingSession,
  GradingReviewId,
  GradingSessionId,
  GradingTaskHandle,
  GradingAssetHandle,
  SaveJudgment,
  StartGrading,
} from '../../../packages/contracts/src/blind-grading.ts';
import {
  listGradingRuns,
  createGrading,
  readGrading,
  readGradingTask,
  saveGradingJudgment,
  readGradingAsset,
  gradingInvitation,
  gradingLifecycle,
  submitGrading,
  gradingOverview,
  revealGrading,
  grantSubmittedGrading,
} from './features/blind-grading.ts';
import { handleErrors, parseRequest } from './http-errors.ts';
import type { FailureLog } from './diagnostics.ts';
import { BuildInfo } from '../../../packages/contracts/src/build.ts';
import {
  ContentId,
  CreateSuite,
  SaveSuite,
  SuiteId,
  SuiteView,
  SuiteHistory,
} from '../../../packages/contracts/src/suites.ts';
import { createSuite, listSuites, readSuite, readSuiteContent, saveSuite, suiteHistory } from './features/suites.ts';

export async function createApp({
  pool,
  build,
  webRoot,
  ready = () => true,
  // Blank settings mean unset; compose and env files pass empty strings for omitted values.
  password = process.env.VIBE_APP_PASSWORD?.trim() ?? '',
  publicUrl = process.env.VIBE_PUBLIC_URL?.trim() || undefined,
  trustedProxy = process.env.VIBE_TRUSTED_PROXY?.split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  log,
}: {
  pool: pg.Pool;
  /** Omitted only where nothing depends on the version. */
  build?: BuildInfo;
  webRoot?: string;
  ready?: () => boolean;
  password?: string;
  publicUrl?: string;
  trustedProxy?: string[];
  log?: FailureLog;
}) {
  const canonicalOrigin = publicUrl === undefined ? undefined : ApiUrl.parse(publicUrl);
  const access = await initializeAccess(pool, password);
  const catalog = modelCatalog(pool);
  const secure = canonicalOrigin?.startsWith('https:') ?? false;
  const app = Fastify({
    logger: false,
    genReqId: () => randomUUID(),
    bodyLimit: 1_000_000,
    trustProxy: trustedProxy ?? false,
  });
  await app.register(cookie);
  app.addHook('onRequest', async (request, reply) => {
    reply
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer');
    const host = request.headers.host;
    // Result previews may only frame granted bundles, and a framed preview cannot navigate elsewhere.
    reply.header(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; frame-src ${canonicalOrigin ?? `http://${host}`}/preview/; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
    // Container and load-balancer probes reach health by address; it reveals only readiness, so it skips the Host check.
    const probe = request.method === 'GET' && request.url === '/api/health';
    if (
      !probe &&
      (!host ||
        (canonicalOrigin ? host !== new URL(canonicalOrigin).host : !/^(127\.0\.0\.1|localhost):\d+$/.test(host)))
    )
      return reply.code(403).send({ error: 'Local access only' });
    if (
      request.url.startsWith('/api/worker/') &&
      (request.headers.origin ||
        request.headers['sec-fetch-site'] ||
        request.headers['sec-fetch-dest'] ||
        request.headers['sec-fetch-user'])
    )
      return reply.code(403).send({ error: 'Worker requests only' });
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
      !request.url.startsWith('/api/worker/') &&
      request.headers.origin !== (canonicalOrigin ?? `http://${host}`)
    )
      return reply.code(403).send({ error: 'Same-origin request required' });
    const path = request.url.split('?')[0] ?? '';
    const publicPath =
      [
        '/api/health',
        '/api/version',
        '/api/access/session',
        '/api/access/login',
        '/api/access/logout',
        '/login',
        '/',
      ].includes(path) ||
      /^\/assets\/[a-zA-Z0-9._-]+$/.test(path) ||
      // Preview files are authorized only by their capability token; the route ignores cookies.
      /^\/preview\/[A-Za-z0-9_-]{43}\//.test(path);
    const gradingPath =
      path.startsWith('/api/grading-invitations/') ||
      path === '/api/blind-grading' ||
      /^\/api\/blind-grading\/[0-9a-f-]{36}(?:\/|$)/.test(path);
    if (
      !publicPath &&
      !gradingPath &&
      !path.startsWith('/api/worker/') &&
      !(await access.authenticated(request.cookies.vibe_session))
    )
      return reply.code(401).send({ error: 'Dashboard login required' });
  });
  handleErrors(app, { log, issues: true, build });
  app.get('/api/health', async (_request, reply) => {
    if (!ready()) return reply.code(503).send({ ok: false });
    await pool.query('SELECT 1');
    return { ok: true };
  });
  app.get('/api/version', async () => BuildInfo.parse(build ?? { version: '0.0.0', commit: null }));
  registerWorkerRoutes(app, pool);
  app.get('/api/access/session', async (request) => ({
    passwordRequired: access.passwordRequired,
    authenticated: await access.authenticated(request.cookies.vibe_session),
  }));
  app.post('/api/access/login', async (request, reply) => {
    const { password: value } = parseRequest(z.object({ password: z.string().max(1024) }).strict(), request.body);
    const session = await access.login(value, request.ip);
    reply.setCookie('vibe_session', session, {
      httpOnly: true,
      sameSite: 'strict',
      secure,
      path: '/',
      maxAge: 12 * 60 * 60,
    });
    return { passwordRequired: access.passwordRequired, authenticated: true };
  });
  app.post('/api/access/logout', async (request, reply) => {
    await access.logout(request.cookies.vibe_session);
    reply.clearCookie('vibe_grading_authority', { httpOnly: true, sameSite: 'strict', secure, path: '/' });
    reply.clearCookie('vibe_session', { httpOnly: true, sameSite: 'strict', secure, path: '/' });
    return { ok: true };
  });
  app.post('/api/runtime-enrollments', async (request) =>
    createEnrollment(
      pool,
      parseRequest(CreateEnrollment, request.body),
      canonicalOrigin ?? `http://${request.headers.host}`,
    ),
  );
  app.get('/api/runtime-access', async () => runtimeAccess(pool));
  app.post('/api/runtimes/:id/revoke', async (request) =>
    revokeRuntime(pool, parseRequest(z.object({ id: RuntimeId }), request.params).id),
  );
  app.post('/api/configured-runs/preview', async (request) =>
    previewRun(pool, parseRequest(ConfigureRun, request.body)),
  );
  app.post('/api/configured-runs', async (request) =>
    createConfiguredRun(pool, parseRequest(CreateConfiguredRun, request.body)),
  );
  app.get('/api/configured-runs', async () => listConfiguredRuns(pool));
  app.get('/api/configured-runs/:id', async (request) =>
    readConfiguredRun(pool, parseRequest(z.object({ id: ConfiguredRunId }), request.params).id),
  );
  app.get('/api/configured-runs/:id/artifacts/:artifactId', async (request, reply) => {
    const params = parseRequest(z.object({ id: ConfiguredRunId, artifactId: z.uuid() }), request.params);
    const bytes = await readArtifact(pool, params.id, params.artifactId);
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Disposition', 'attachment; filename="artifact.bin"')
      .header('X-Content-Type-Options', 'nosniff')
      .send(bytes);
  });
  registerArtifactViewer(app, pool);
  registerGradingViewer(app, pool);
  registerPreviewFiles(app, pool, (request) => canonicalOrigin ?? `http://${request.headers.host}`);
  app.get('/api/blind-grading/runs', async () => listGradingRuns(pool));
  app.post('/api/blind-grading', async (request, reply) => {
    const { reviewId, ...options } = parseRequest(StartGrading, request.body);
    const existing = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .safeParse(request.cookies.vibe_grading_authority);
    const authority = existing.success ? existing.data : randomBytes(32).toString('hex');
    const id = await createGrading(pool, reviewId, authority, options);
    reply.setCookie('vibe_grading_authority', authority, {
      httpOnly: true,
      sameSite: 'strict',
      secure,
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
    });
    return BlindGradingSession.parse(await readGrading(pool, id, authority));
  });
  app.get('/api/blind-grading/:id', async (request) =>
    readGrading(
      pool,
      parseRequest(z.object({ id: GradingSessionId }), request.params).id,
      request.cookies.vibe_grading_authority ?? '',
    ),
  );
  app.get('/api/blind-grading/:id/tasks/:task', async (request) => {
    const { id, task } = parseRequest(z.object({ id: GradingSessionId, task: GradingTaskHandle }), request.params);
    return readGradingTask(pool, id, request.cookies.vibe_grading_authority ?? '', task);
  });
  app.post('/api/blind-grading/:id/judgments', async (request) =>
    saveGradingJudgment(
      pool,
      parseRequest(z.object({ id: GradingSessionId }), request.params).id,
      request.cookies.vibe_grading_authority ?? '',
      parseRequest(SaveJudgment, request.body),
    ),
  );
  app.get('/api/blind-grading/:id/assets/:asset', async (request, reply) => {
    const { id, asset } = parseRequest(z.object({ id: GradingSessionId, asset: GradingAssetHandle }), request.params);
    const result = await readGradingAsset(pool, id, request.cookies.vibe_grading_authority ?? '', asset);
    return reply
      .header('Content-Type', result.mediaType)
      .header('Content-Disposition', `${result.previewable ? 'inline' : 'attachment'}; filename="result.bin"`)
      .header('Content-Security-Policy', "sandbox; default-src 'none'")
      .send(result.bytes);
  });
  app.get('/api/model-catalog', async () => catalog());
  app.get('/api/results', async (request) => readResults(pool, parseRequest(ResultsQuery, request.query)));
  app.get('/api/dashboard/runs', async () => dashboardRuns(pool));
  app.get('/api/dashboard/runtimes', async () => dashboardRuntimes(pool));
  app.post('/api/runtimes/:id/delete', async (request) =>
    deleteRuntime(pool, parseRequest(z.object({ id: RuntimeId }), request.params).id),
  );
  app.post('/api/configured-runs/:id/cancel', async (request) =>
    cancelRun(pool, parseRequest(z.object({ id: ConfiguredRunId }), request.params).id),
  );
  app.post('/api/configured-runs/:id/gradings/:session/view', async (request, reply) => {
    const params = parseRequest(z.object({ id: ConfiguredRunId, session: GradingSessionId }), request.params);
    const existing = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .safeParse(request.cookies.vibe_grading_authority);
    const authority = existing.success ? existing.data : randomBytes(32).toString('hex');
    const result = await grantSubmittedGrading(pool, params.id, params.session, authority);
    reply.setCookie('vibe_grading_authority', authority, {
      httpOnly: true,
      sameSite: 'strict',
      secure,
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
    });
    return result;
  });
  app.get('/api/configured-runs/:id/gradings', async (request) =>
    gradingOverview(
      pool,
      parseRequest(z.object({ id: ConfiguredRunId }), request.params).id,
      request.cookies.vibe_grading_authority ?? '',
    ),
  );
  app.get('/api/grading-invitations/:id', async (request) =>
    gradingInvitation(pool, parseRequest(z.object({ id: GradingReviewId }), request.params).id),
  );
  app.get('/api/blind-grading/:id/lifecycle', async (request) =>
    gradingLifecycle(
      pool,
      parseRequest(z.object({ id: GradingSessionId }), request.params).id,
      request.cookies.vibe_grading_authority ?? '',
    ),
  );
  app.post('/api/blind-grading/:id/submit', async (request) =>
    submitGrading(
      pool,
      parseRequest(z.object({ id: GradingSessionId }), request.params).id,
      request.cookies.vibe_grading_authority ?? '',
    ),
  );
  app.get('/api/blind-grading/:id/reveal', async (request) =>
    revealGrading(
      pool,
      parseRequest(z.object({ id: GradingSessionId }), request.params).id,
      request.cookies.vibe_grading_authority ?? '',
    ),
  );
  app.get('/api/runtimes', async () => listRuntimes(pool));
  app.get('/api/suites', async () => listSuites(pool));
  app.post('/api/suites', async (request) =>
    SuiteView.parse(await createSuite(pool, parseRequest(CreateSuite, request.body))),
  );
  app.get('/api/suites/:id', async (request) =>
    SuiteView.parse(await readSuite(pool, parseRequest(z.object({ id: SuiteId }), request.params).id)),
  );
  app.post('/api/suites/:id', async (request) =>
    SuiteView.parse(
      await saveSuite(
        pool,
        parseRequest(z.object({ id: SuiteId }), request.params).id,
        parseRequest(SaveSuite, request.body),
      ),
    ),
  );
  app.get('/api/suites/:id/history', async (request) =>
    SuiteHistory.parse(await suiteHistory(pool, parseRequest(z.object({ id: SuiteId }), request.params).id)),
  );
  app.get('/api/suites/:id/contents/:contentId', async (request) => {
    const params = parseRequest(z.object({ id: SuiteId, contentId: ContentId }), request.params);
    return readSuiteContent(pool, params.id, params.contentId);
  });
  if (webRoot) {
    await app.register(staticFiles, { root: webRoot });
    app.get('/login', (_request, reply) => reply.sendFile('index.html'));
    app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'Not found' }));
  }
  return app;
}
