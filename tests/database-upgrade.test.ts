import { afterAll, beforeAll, expect, test } from 'vitest';
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { createApp } from '../apps/server/src/app.ts';
import { connectDatabase } from '../apps/server/src/db.ts';
import { ConfiguredRunView } from '../packages/contracts/src/configured-runs.ts';
import { DashboardRuns } from '../packages/contracts/src/dashboard.ts';
import { toGrade } from '../packages/contracts/src/suites.ts';
import { ResultsData } from '../packages/contracts/src/results.ts';
import { startDatabase } from '../scripts/local-database.ts';

const fixtures = 'tests/fixtures/databases';
let root: string;
let database: Awaited<ReturnType<typeof startDatabase>>;
beforeAll(async () => {
  await mkdir('.artifacts', { recursive: true });
  root = await mkdtemp(resolve('.artifacts/database-upgrade-'));
  database = await startDatabase(join(root, 'postgres'));
});
afterAll(async () => {
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

/** A database as an older version left it: that version's schema, holding data that version wrote. */
async function olderDatabase(schema: string) {
  const name = `upgrade_${schema}`;
  const admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`).finally(() => admin.end());
  const url = new URL(database.url);
  url.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  await client.query('CREATE TABLE schema_migrations (name text PRIMARY KEY)');
  for (const file of (await readdir('db/migrations')).sort().filter((file) => file.slice(0, 3) <= schema)) {
    await client.query(await readFile(join('db/migrations', file), 'utf8'));
    await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [file]);
  }
  await client.query(await readFile(join(fixtures, `${schema}.sql`), 'utf8'));
  return { url: url.href, client };
}

type Contents = Map<string, { columns: string[]; rows: string[] }>;
/** Every row of every table, limited to the given columns where a table had fewer before. */
async function contents(client: pg.Client | pg.Pool, before?: Contents): Promise<Contents> {
  const { rows: tables } = await client.query(
    "SELECT table_name AS name, array_agg(column_name::text ORDER BY column_name) AS columns FROM information_schema.columns WHERE table_schema='public' AND table_name<>'schema_migrations' GROUP BY 1",
  );
  const result: Contents = new Map();
  for (const { name, columns: present } of tables) {
    if (before && !before.has(name)) continue;
    const columns: string[] = before?.get(name)?.columns ?? present;
    const { rows } = await client.query(
      `SELECT to_jsonb(t)::text AS row FROM (SELECT ${columns.join(',')} FROM ${name}) t ORDER BY 1`,
    );
    result.set(name, { columns, rows: rows.map(({ row }) => row) });
  }
  return result;
}

const outcomeOf = ({ state }: ConfiguredRunView['attempts'][number]) =>
  state.kind === 'terminal' ? state.outcome : undefined;
/** What the current application shows of the finished run, its files, and its gradings. */
async function history(pool: pg.Pool) {
  const app = await createApp({ pool, password: '' });
  const headers = { host: 'localhost:1' };
  const get = async (url: string) => {
    const response = await app.inject({ url, headers });
    expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
    return response;
  };
  try {
    const runs = DashboardRuns.parse((await get('/api/dashboard/runs')).json());
    const views = [];
    for (const { id } of runs) {
      const view = ConfiguredRunView.parse((await get(`/api/configured-runs/${id}`)).json());
      for (const attempt of view.attempts)
        for (const artifact of outcomeOf(attempt)?.artifacts ?? []) {
          const { rawPayload } = await get(`/api/configured-runs/${id}/artifacts/${artifact.id}`);
          expect(createHash('sha256').update(rawPayload).digest('hex')).toBe(artifact.sha256);
        }
      views.push({ view, gradings: (await get(`/api/configured-runs/${id}/gradings`)).json() });
    }
    const results = ResultsData.parse((await get('/api/results?from=2000-01-01&to=2100-01-01&source=fixture')).json());
    return { runs, views, results };
  } finally {
    await app.close();
  }
}

test.each([
  { schema: '008', submitted: false },
  { schema: '011', submitted: true },
])(
  'OPS-7: a populated database at migration $schema keeps every record and stays readable',
  async ({ schema, submitted }) => {
    const { url, client } = await olderDatabase(schema);
    let before: Contents;
    try {
      before = await contents(client);
    } finally {
      await client.end();
    }
    for (const table of ['configured_runs', 'attempt_outcomes', 'configured_artifacts', 'blind_grading_judgments'])
      expect(before.get(table)?.rows.length, table).toBeGreaterThan(0);

    const pool = await connectDatabase(url);
    try {
      expect(
        (await pool.query('SELECT name FROM schema_migrations ORDER BY name')).rows.map(({ name }) => name),
      ).toEqual((await readdir('db/migrations')).sort());
      expect(await contents(pool, before)).toEqual(before);

      const { runs, views, results } = await history(pool);
      expect(runs).toHaveLength(2);
      const finished = views.find(({ view }) => view.attempts.every(outcomeOf));
      expect(finished?.view.attempts.map((attempt) => outcomeOf(attempt)?.kind).sort()).toEqual([
        ...Array(10).fill('completed'),
        ...Array(5).fill('failed'),
        ...Array(5).fill('skipped'),
      ]);
      const graded = before
        .get('blind_grading_judgments')!
        .rows.map((row) => JSON.parse(row).value)
        .flatMap((value) => (value.kind === 'graded' ? [toGrade(value.selection)] : []));
      // Unsubmitted gradings are shown only to the browser that started them.
      expect(finished?.gradings).toMatchObject(
        submitted ? [{ total: 18, graded: graded.length, submittedAt: expect.any(String) }] : [],
      );
      // Only submitted gradings count as results.
      expect(results.observations.map(({ grade }) => grade).sort()).toEqual(submitted ? graded.sort() : []);
    } finally {
      await pool.end();
    }
  },
);

test('OPS-8: a failed migration leaves the older database unchanged, and starting again completes the upgrade', async () => {
  const admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  await admin.query('CREATE DATABASE failed_upgrade TEMPLATE template0').finally(() => admin.end());
  const url = new URL(database.url);
  url.pathname = '/failed_upgrade';
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    await client.query('CREATE TABLE schema_migrations (name text PRIMARY KEY)');
    for (const file of (await readdir('db/migrations')).sort().filter((file) => file < '009')) {
      await client.query(await readFile(join('db/migrations', file), 'utf8'));
      await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [file]);
    }
    await client.query(await readFile(join(fixtures, '008.sql'), 'utf8'));
    // The last migration cannot create its table, after the ones before it have already run.
    await client.query('CREATE TABLE endpoint_catalogs (obstacle text)');
    const before = await contents(client);
    await expect(connectDatabase(url.href)).rejects.toThrow('already exists');
    expect(await contents(client)).toEqual(before);
    expect((await client.query('SELECT count(*)::int AS count FROM schema_migrations')).rows).toEqual([{ count: 8 }]);
    await client.query('DROP TABLE endpoint_catalogs');
    before.delete('endpoint_catalogs');
    const pool = await connectDatabase(url.href);
    try {
      expect(await contents(pool, before)).toEqual(before);
    } finally {
      await pool.end();
    }
  } finally {
    await client.end();
  }
});

test('OPS-9: a copy of the stopped embedded database restores everything after later changes and a lost state directory', async () => {
  const state = join(root, 'embedded');
  const backup = join(root, 'embedded-backup');
  const open = async <T>(use: (pool: pg.Pool) => Promise<T>) => {
    const embedded = await startDatabase(join(state, 'postgres'));
    try {
      const pool = await connectDatabase(embedded.url);
      try {
        return await use(pool);
      } finally {
        await pool.end();
      }
    } finally {
      await embedded.stop();
    }
  };
  const saved = await open(async (pool) => {
    await pool.query(await readFile(join(fixtures, '011.sql'), 'utf8'));
    return { records: await contents(pool), shown: await history(pool) };
  });
  await cp(state, backup, { recursive: true, preserveTimestamps: true });
  await open((pool) => pool.query('UPDATE runtime_enrollments SET expires_at = now()'));
  await rm(state, { recursive: true });
  await cp(backup, state, { recursive: true, preserveTimestamps: true });
  await open(async (pool) => {
    expect(await contents(pool)).toEqual(saved.records);
    expect(await history(pool)).toEqual(saved.shown);
  });
});
