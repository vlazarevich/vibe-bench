import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startDatabase } from '../scripts/local-database.ts';
import { createApp } from '../apps/server/src/app.ts';
import { connectDatabase } from '../apps/server/src/db.ts';
import { describeError, type FailureRecord } from '../apps/server/src/diagnostics.ts';
import { createWorkerApp } from '../apps/server/src/worker-app.ts';

let database: Awaited<ReturnType<typeof startDatabase>>;
let pool: Awaited<ReturnType<typeof connectDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let worker: ReturnType<typeof createWorkerApp>;
let url: string;
let workerUrl: string;
const records: FailureRecord[] = [];
const log = (record: FailureRecord) => void records.push(record);
beforeAll(async () => {
  await mkdir('.artifacts', { recursive: true });
  database = await startDatabase(join(await mkdtemp(resolve('.artifacts/server-errors-')), 'postgres'));
  pool = await connectDatabase(database.url);
  app = await createApp({ pool, log });
  url = await app.listen({ host: '127.0.0.1', port: 0 });
  worker = createWorkerApp({ pool, log });
  workerUrl = await worker.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  await worker?.close();
  await app?.close();
  await pool?.end();
  await database?.stop();
});
beforeEach(() => {
  records.length = 0;
});

async function expectLoggedFailure(response: Response) {
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'Request failed' });
  expect(records).toHaveLength(1);
  const record = records[0]!;
  expect(record.requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(response.headers.get('x-request-id')).toBe(record.requestId);
  return record;
}

test('OPS-1/OPS-2: both listeners log unexpected failures under the returned request ID without request secrets', async () => {
  await pool.query('ALTER TABLE preview_grants RENAME TO preview_grants_away');
  await pool.query('ALTER TABLE runtime_credentials RENAME TO runtime_credentials_away');
  try {
    const token = 'a'.repeat(43);
    const preview = await expectLoggedFailure(
      await fetch(`${url}/preview/${token}/private-name.html?q=private-query`, {
        headers: { cookie: 'vibe_session=private-cookie', 'x-request-id': 'forged' },
      }),
    );
    expect(preview).toMatchObject({
      event: 'request_failed',
      method: 'GET',
      route: '/preview/:token/*',
      error: { type: 'DatabaseError', code: '42P01' },
    });
    expect(preview.error.frames.some((frame) => frame.includes('apps/server/src/features/html-preview.ts:'))).toBe(
      true,
    );
    expect(JSON.stringify(preview)).not.toMatch(new RegExp(`${token}|private-|forged|${process.cwd()}`));

    records.length = 0;
    const status = await expectLoggedFailure(
      await fetch(`${workerUrl}/api/worker/status`, {
        headers: { authorization: `Bearer ${randomUUID()}.${'b'.repeat(64)}` },
      }),
    );
    expect(status).toMatchObject({ method: 'GET', route: '/api/worker/status', error: { code: '42P01' } });
    expect(JSON.stringify(status)).not.toContain('b'.repeat(64));
  } finally {
    await pool.query('ALTER TABLE preview_grants_away RENAME TO preview_grants');
    await pool.query('ALTER TABLE runtime_credentials_away RENAME TO runtime_credentials');
  }
});

test('OPS-3: invalid stored data is a logged server failure, not a client validation error', async () => {
  await pool.query(
    `INSERT INTO endpoint_catalogs(fetched_at,tier,models,endpoint) VALUES(now(),'pro','[{"private-stored-key":"private-stored-value"}]','https://artificialanalysis.ai/api/v2/language/models')`,
  );
  try {
    const record = await expectLoggedFailure(await fetch(`${url}/api/model-catalog`));
    expect(record.route).toBe('/api/model-catalog');
    expect(record.error.type).toBe('ZodError');
    expect(JSON.stringify(record)).not.toContain('private-stored');
  } finally {
    await pool.query('DELETE FROM endpoint_catalogs');
  }
});

test('OPS-4: expected client errors keep their responses and are not logged', async () => {
  const post = (path: string, body: string) =>
    fetch(url + path, { method: 'POST', headers: { origin: url, 'content-type': 'application/json' }, body });
  const invalid = await post('/api/suites', '{}');
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: 'Invalid request', issues: [{ path: ['definition'] }] });
  expect((await post('/api/suites', '{')).status).toBe(400);
  expect((await fetch(`${url}/api/suites/${randomUUID()}`)).status).toBe(404);
  expect((await fetch(`${workerUrl}/api/worker/status`)).status).toBe(401);
  const enrollment = await fetch(`${workerUrl}/api/worker/enrollments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(enrollment.status).toBe(400);
  expect(await enrollment.json()).toEqual({ error: 'Invalid request' });
  expect(invalid.headers.get('x-request-id')).toBeNull();
  expect(records).toEqual([]);
});

test('OPS-2: error descriptions omit messages, including ones that imitate stack frames', () => {
  const imitation = new Error('private\n    at private (/home/private/apps/private.ts:1:1)');
  const described = describeError(Object.assign(imitation, { code: 'private code' }));
  expect(described.type).toBe('Error');
  expect(described.code).toBeUndefined();
  expect(described.frames[0]).toMatch(/^(?:.* )?server-errors\.test\.ts:\d+:\d+$/);
  expect(JSON.stringify(described)).not.toContain('private');
  const unlocatable = Object.assign(new Error('replaced'), {
    stack: 'Error: private original\n    at private (/srv/private.ts:1:1)',
  });
  expect(describeError(unlocatable).frames).toEqual([]);
  expect(describeError('private')).toEqual({ type: 'NonError', frames: [] });
});
