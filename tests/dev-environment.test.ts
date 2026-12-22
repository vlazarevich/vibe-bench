import { afterAll, beforeAll, expect, test } from 'vitest';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { parseEnv, promisify } from 'node:util';
import { DashboardClient } from '../scripts/dev/client.ts';
import {
  devPaths,
  portAvailable,
  readEnvironment,
  readState,
  writeState,
  type Environment,
} from '../scripts/dev/environment.ts';
import { seed } from '../scripts/dev/seed.ts';
import { calm, writeControl } from '../scripts/dev/simulator.ts';
import { copyRepository } from './dev-copies.ts';
import { GradingOverview } from '../packages/contracts/src/blind-grading.ts';
import { ConfiguredRunView } from '../packages/contracts/src/configured-runs.ts';
import { DashboardRuns, DashboardRuntimes } from '../packages/contracts/src/dashboard.ts';
import { ModelCatalog } from '../packages/contracts/src/model-catalog.ts';
import { ResultsData } from '../packages/contracts/src/results.ts';
import { runs, suites } from '../scripts/dev/dataset.ts';
import { SuiteList, SuiteView } from '../packages/contracts/src/suites.ts';

const exec = promisify(execFile);
// Paths with spaces must work, and /tmp keeps the copies out of this repository's own worktree list.
let directory: string;
let primary: string;
let other: string;
let canary: string;
const catalogKeys: (string | undefined)[] = [];
const catalog = createServer((request, response) => {
  catalogKeys.push(request.headers['x-api-key'] as string | undefined);
  response.end(
    JSON.stringify({
      tier: 'pro',
      pagination: { page: 1, total_pages: 1, has_more: false },
      data: [{ id: 'live', name: 'Live stand-in', slug: 'live', model_creator: { name: 'Provider' } }],
    }),
  );
});
let ambient: NodeJS.ProcessEnv;

async function dev(root: string, ...args: string[]) {
  return exec(join(root, 'scripts/dev.sh'), args, { env: ambient }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: { code: number; stdout: string; stderr: string }) => ({
      code: error.code,
      stdout: error.stdout,
      stderr: error.stderr,
    }),
  );
}
async function ok(root: string, ...args: string[]) {
  const result = await dev(root, ...args);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return result.stdout;
}
async function environment(root: string): Promise<Environment> {
  const value = await readEnvironment(root, primary);
  if (!value) throw new Error('Not set up');
  return value;
}
async function connect(root: string) {
  const client = new DashboardClient(await environment(root));
  await client.signIn();
  return client;
}
const pid = async (root: string, service: string) =>
  (JSON.parse(await readFile(join(root, '.local/dev/run', `${service}.json`), 'utf8')) as { pid: number }).pid;
const variables = async (id: number) =>
  Object.fromEntries(
    (await readFile(`/proc/${id}/environ`, 'utf8')).split('\0').map((entry) => entry.split(/=(.*)/s).slice(0, 2)),
  );
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'vibe dev '));
  primary = join(directory, 'primary');
  other = join(directory, 'other');
  const portBase = await copyRepository(primary, { other });
  await mkdir(join(primary, '.local'));
  await writeFile(
    join(primary, '.local/dev.json'),
    JSON.stringify({
      worktreeOrigin: 'https://wt{slot}.dev.example',
      portBase,
      maxSlots: 3,
      env: {
        VIBE_DEV_PASSWORD: { command: `echo "shared \$& #1's"` },
        // Only a live start may run this.
        ARTIFICIAL_ANALYSIS_API_KEY: { command: `touch '${join(directory, 'live-command')}'; echo machine-key` },
      },
    }),
  );
  // This worktree replaces the managed defaults with a plain localhost address.
  await mkdir(join(other, '.local'));
  await writeFile(join(other, '.local/dev.json'), JSON.stringify({ portBase, maxSlots: 3 }));

  // Stand-ins for installed, signed-in harnesses. Any call leaves a trace.
  canary = join(directory, 'harness-calls');
  const bin = join(directory, 'bin');
  await mkdir(bin);
  for (const name of ['codex', 'claude', 'opencode'])
    await writeFile(
      join(bin, name),
      `#!/bin/sh\necho "${name} $*" >> '${canary}'\nexec '${process.execPath}' '${resolve('scripts/dev/simulated-harness.mjs')}' ${name} "$@"\n`,
      { mode: 0o755 },
    );
  await new Promise<void>((done) => catalog.listen(0, '127.0.0.1', done));
  const address = catalog.address();
  if (address === null || typeof address === 'string') throw new Error('Catalog has no port');
  ambient = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    DATABASE_URL: 'postgres://nobody:secret@127.0.0.1:9/production',
    POSTGRES_URL: 'postgres://nobody:secret@127.0.0.1:9/production',
    PGHOST: '127.0.0.9',
    VIBE_APP_PASSWORD: 'ambient-password',
    VIBE_PUBLIC_URL: 'https://production.example',
    VIBE_LOCAL_ROOT: join(directory, 'ambient-root'),
    VIBE_MODEL_CATALOG_URL: `http://127.0.0.1:${address.port}/models`,
    ANTHROPIC_API_KEY: 'ambient-provider-key',
  };
}, 60_000);

afterAll(async () => {
  await Promise.all([primary, other].map(async (root) => (await exists(join(root, 'scripts'))) && dev(root, 'down')));
  await new Promise((done) => catalog.close(done));
  await rm(directory, { recursive: true, force: true });
}, 120_000);

test('worktrees start side by side, offline, with separate addresses, access, and data', async () => {
  await writeFile(join(primary, '.env'), 'KEEP=this\nDATABASE_URL=postgres://nobody@127.0.0.1:9/file');
  expect((await dev(primary, 'url')).stderr).toContain('scripts/dev.sh setup');
  const [seeded, empty] = await Promise.all([ok(primary, 'up'), ok(other, 'up', '--empty')]);
  const [managed, local] = [await environment(primary), await environment(other)];
  expect(managed.origin).toBe(`https://wt${managed.slot}.dev.example`);
  expect(local.origin).toBe(`http://127.0.0.1:${local.port}`);
  expect(managed.slot).not.toBe(local.slot);
  expect(managed.password).toBe("shared $& #1's");
  expect(await exists(join(directory, 'live-command'))).toBe(false);
  expect(seeded).toContain(`Ready at ${managed.origin} (simulated)`);
  expect(seeded).not.toContain(managed.password);
  expect(empty).toContain(`Ready at ${local.origin} (simulated)`);
  expect((await ok(primary, 'url')).trim()).toBe(managed.origin);
  expect(parseEnv(await readFile(join(primary, '.env'), 'utf8'))).toMatchObject({ KEEP: 'this' });
  expect((await stat(join(primary, '.env'))).mode & 0o777).toBe(0o600);

  // The remote address needs its Host and the password; localhost needs neither.
  expect((await fetch(`http://127.0.0.1:${managed.port}/api/dashboard/runs`)).status).toBe(403);
  expect((await new DashboardClient(managed).attempt('GET', '/api/dashboard/runs')).status).toBe(401);
  expect(await (await fetch(`${local.origin}/api/dashboard/runs`)).json()).toEqual([]);

  const client = await connect(primary);
  expect(await client.get('/api/dashboard/runs', DashboardRuns)).toHaveLength(runs.length);
  expect(
    (await client.get('/api/results?source=live&from=2000-01-01&to=2100-01-01', ResultsData)).observations.length,
  ).toBeGreaterThan(400);
  expect((await client.get('/api/model-catalog', ModelCatalog)).models.map((model) => model.name)).toContain(
    'Meridian (simulated)',
  );
  for (const root of [primary, other]) {
    const runtimes = await (await connect(root)).get('/api/dashboard/runtimes', DashboardRuntimes);
    expect(runtimes).toMatchObject([
      {
        state: 'ready',
        registration: {
          harnesses: { codex: { kind: 'ready' }, claude: { kind: 'ready' }, opencodeGo: { kind: 'ready' } },
        },
      },
    ]);
    for (const service of ['dashboard', 'runner']) {
      const env = await variables(await pid(root, service));
      expect(env.HOME).toBe(join(root, '.local/dev/home'));
      for (const name of [
        'DATABASE_URL',
        'POSTGRES_URL',
        'PGHOST',
        'ANTHROPIC_API_KEY',
        'ARTIFICIAL_ANALYSIS_API_KEY',
        'SSH_AUTH_SOCK',
        'DBUS_SESSION_BUS_ADDRESS',
      ])
        expect(env, name).not.toHaveProperty(name);
    }
  }
  expect(await exists(canary)).toBe(false);
  expect(catalogKeys).toEqual([]);
  expect(await exists(join(directory, 'ambient-root'))).toBe(false);
  const listing = await ok(other, 'ls');
  expect(listing).toMatch(new RegExp(`main +simulated +${managed.origin} `));
  expect(listing).toMatch(new RegExp(`other +simulated +${local.origin} `));
}, 150_000);

test('restarts, repeated seeding, runner control, and re-pairing keep existing work', async () => {
  const before = await environment(primary);
  let client = await connect(primary);
  const listed = (await client.get('/api/suites', SuiteList)).find((entry) => entry.title === 'Everyday writing');
  const suite = await client.get(`/api/suites/${listed!.suiteId}`, SuiteView);
  // Removing the seed's own identifiers must not make the seed add a second suite.
  const definition = { ...suite.content.definition, title: 'Edited by a reviewer', categories: [] };
  await client.post(`/api/suites/${listed!.suiteId}`, SuiteView, {
    expectedContentId: suite.content.contentId,
    change: 'minor',
    definition,
  });
  const dashboard = await pid(primary, 'dashboard');
  const runner = await pid(primary, 'runner');
  await ok(primary, 'up');
  expect([await pid(primary, 'dashboard'), await pid(primary, 'runner')]).toEqual([dashboard, runner]);

  await ok(primary, 'runner', 'stop');
  // An exited process stays visible until its parent reaps it.
  await expect.poll(() => exists(`/proc/${runner}`)).toBe(false);
  expect(await ok(primary, 'ls')).toContain('simulated, runner stopped');
  expect((await dev(primary, 'seed', '--workflow')).stderr).toContain('runner start');
  const [runtime] = await client.get('/api/dashboard/runtimes', DashboardRuntimes);
  expect((await client.attempt('POST', `/api/runtimes/${runtime!.id}/revoke`, {})).status).toBe(200);
  await ok(primary, 'runner', 'start');
  expect(await client.get('/api/dashboard/runtimes', DashboardRuntimes)).toMatchObject([
    { id: runtime!.id, state: 'ready', connected: true },
  ]);
  expect(await pid(primary, 'dashboard')).toBe(dashboard);

  await ok(primary, 'down');
  await ok(primary, 'down');
  await expect.poll(() => exists(`/proc/${dashboard}`)).toBe(false);
  expect(await portAvailable(before.port)).toBe(true);
  expect(await ok(other, 'ls')).toMatch(/main +stopped/);
  await ok(primary, 'up');
  await ok(primary, 'seed');
  expect(await environment(primary)).toEqual(before);
  client = await connect(primary);
  const titles = (await client.get('/api/suites', SuiteList)).map((entry) => entry.title);
  expect(titles).toHaveLength(suites.length);
  expect(titles).toContain('Edited by a reviewer');
  expect(await client.get('/api/dashboard/runs', DashboardRuns)).toHaveLength(runs.length);
}, 150_000);

test('a failing or unknown machine setting is reported without its value and changes nothing', async () => {
  const path = join(primary, '.local/dev.json');
  const original = await readFile(path, 'utf8');
  const config = JSON.parse(original) as { env: object };
  const dashboard = await pid(primary, 'dashboard');
  try {
    await writeFile(
      path,
      JSON.stringify({
        ...config,
        env: { ...config.env, ARTIFICIAL_ANALYSIS_API_KEY: { command: 'echo private-output >&2; exit 1' } },
      }),
    );
    const failed = await dev(primary, 'up', '--live');
    expect(failed).toMatchObject({ code: 1 });
    expect(failed.stderr).toContain('The command for ARTIFICIAL_ANALYSIS_API_KEY');
    expect(failed.stderr).not.toContain('private-output');
    expect(await pid(primary, 'dashboard')).toBe(dashboard);
    await writeFile(path, JSON.stringify({ ...config, env: { DATABASE_URL: 'private-output' } }));
    const invalid = await dev(primary, 'url');
    expect(invalid).toMatchObject({ code: 1 });
    expect(invalid.stderr).toContain('invalid settings');
    expect(invalid.stderr).not.toContain('private-output');
  } finally {
    await writeFile(path, original);
  }
}, 30_000);

test('an interrupted workflow continues its own records, and a direct load is refused as a whole while the runner works', async () => {
  const interrupted = await connect(other);
  const post = interrupted.post.bind(interrupted);
  interrupted.post = (path, schema, body) =>
    path.endsWith('/submit') ? Promise.reject(new Error('interrupted')) : post(path, schema, body);
  await expect(
    seed(interrupted, (await readState(other))!, (state) => writeState(other, state), 'workflow'),
  ).rejects.toThrow('interrupted');
  const client = await connect(other);
  const [first] = await client.get('/api/dashboard/runs', DashboardRuns);
  expect(first).toMatchObject({ state: 'done', gradings: 0 });

  // Someone's own run occupies the runner until its model answers.
  const { snapshot } = await client.get(`/api/configured-runs/${first!.id}`, ConfiguredRunView);
  writeControl(devPaths(other).control, { ...calm, onlyRuns: [] });
  const own = await client.post('/api/configured-runs', ConfiguredRunView, {
    requestId: crypto.randomUUID(),
    contentId: snapshot.content.contentId,
    runtimeId: snapshot.runtimeId,
    selection: { kind: 'all' },
    entrants: snapshot.entrants,
    source: 'live',
  });
  const ownState = async () =>
    (await client.get('/api/dashboard/runs', DashboardRuns)).find((run) => run.id === own.runId)?.state;
  await expect.poll(ownState, { timeout: 20_000 }).toBe('running');
  const refused = await dev(other, 'seed');
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain('Nothing was loaded');
  expect(await client.get('/api/dashboard/runs', DashboardRuns)).toHaveLength(2);
  expect(
    (await client.get(`/api/configured-runs/${first!.id}/gradings`, GradingOverview)).filter(
      (entry) => entry.submittedAt,
    ),
  ).toEqual([]);
  writeControl(devPaths(other).control, calm);
  await expect.poll(ownState, { timeout: 40_000 }).toBe('done');

  await ok(other, 'seed');
  const loaded = await ok(other, 'state');
  await ok(other, 'seed');
  expect(await ok(other, 'state')).toBe(loaded);
  expect(await client.get('/api/suites', SuiteList)).toHaveLength(suites.length);
  expect(await client.get('/api/dashboard/runs', DashboardRuns)).toHaveLength(runs.length + 1);
  const gradings = await client.get(`/api/configured-runs/${first!.id}/gradings`, GradingOverview);
  expect(gradings.map((entry) => entry.submittedAt === null)).toEqual([false, false]);
}, 120_000);

test('--live switches harnesses and catalog together on the same data and never picks up pending work', async () => {
  let client = await connect(primary);
  const state = await readState(primary);
  const [finished] = await client.get('/api/dashboard/runs', DashboardRuns);
  const original = await client.get(`/api/configured-runs/${finished!.id}`, ConfiguredRunView);
  await ok(primary, 'runner', 'stop');
  const pending = await client.post('/api/configured-runs', ConfiguredRunView, {
    requestId: crypto.randomUUID(),
    contentId: original.snapshot.content.contentId,
    runtimeId: state!.runtimeId,
    selection: { kind: 'all' },
    entrants: original.snapshot.entrants,
    source: 'live',
  });
  const refused = await dev(primary, 'up', '--live');
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain('Unfinished simulated runs would continue in live mode: #');
  expect(await ok(primary, 'ls')).toContain('simulated, runner stopped');
  // From a full stop the dashboard starts so the run can be cancelled, but the runner does not.
  await ok(primary, 'down');
  expect((await dev(primary, 'up', '--live')).code).toBe(1);
  expect(await ok(primary, 'ls')).toContain('live, runner stopped');
  expect(await exists(canary)).toBe(false);
  client = await connect(primary);
  await client.attempt('POST', `/api/configured-runs/${pending.runId}/cancel`, {});

  expect(await ok(primary, 'up', '--live')).toContain('can cost money');
  expect((await client.get('/api/model-catalog', ModelCatalog)).models.map((model) => model.name)).toEqual([
    'Live stand-in',
  ]);
  expect(new Set(catalogKeys)).toEqual(new Set(['machine-key']));
  expect(await readFile(canary, 'utf8')).toContain('codex app-server');
  expect((await variables(await pid(primary, 'runner'))).DATABASE_URL).toBeUndefined();
  expect((await client.get('/api/dashboard/runs', DashboardRuns)).map((run) => run.id)).toContain(finished!.id);
  expect(await client.get('/api/dashboard/runtimes', DashboardRuntimes)).toMatchObject([
    { id: state!.runtimeId, state: 'ready' },
  ]);
  expect((await dev(primary, 'seed')).stderr).toContain('simulated services');

  expect(await readFile(join(primary, '.env'), 'utf8')).not.toContain('machine-key');

  const calls = await readFile(canary, 'utf8');
  const requests = catalogKeys.length;
  await ok(primary, 'up');
  expect((await client.get('/api/model-catalog', ModelCatalog)).models.map((model) => model.name)).toContain(
    'Meridian (simulated)',
  );
  expect((await client.get('/api/dashboard/runs', DashboardRuns)).map((run) => run.id)).toContain(finished!.id);
  expect(await readFile(canary, 'utf8')).toBe(calls);
  expect(catalogKeys).toHaveLength(requests);
}, 150_000);

test('reset restores one environment and leaves its settings and the other worktree alone', async () => {
  const settings = await readFile(join(primary, '.env'), 'utf8');
  const untouched = await pid(other, 'dashboard');
  await writeFile(join(primary, '.local/notes'), 'mine');
  await ok(primary, 'reset');
  const client = await connect(primary);
  expect((await client.get('/api/suites', SuiteList)).map((suite) => suite.title)).toContain('Everyday writing');
  expect(await client.get('/api/dashboard/runs', DashboardRuns)).toHaveLength(runs.length);
  expect(await readFile(join(primary, '.env'), 'utf8')).toBe(settings);
  expect(await readFile(join(primary, '.local/notes'), 'utf8')).toBe('mine');
  expect(await pid(other, 'dashboard')).toBe(untouched);

  // A killed dashboard leaves no database behind, and the next start recovers.
  process.kill(await pid(primary, 'dashboard'), 'SIGKILL');
  await setTimeout(200);
  await ok(primary, 'up');
  expect(await (await connect(primary)).get('/api/suites', SuiteList)).toHaveLength(suites.length);

  // The environment outlives the session that started it, even when systemd stops that whole session.
  // Hosts without a systemd user session, such as some CI machines, have no such scope to stop.
  const unit = `vibe-dev-test-${process.pid}`;
  const scope = ['--user', '--scope', '--collect', '--quiet'];
  if (
    await exec('systemd-run', [...scope, 'true']).then(
      () => true,
      () => false,
    )
  ) {
    await ok(primary, 'down');
    const session = exec(
      'systemd-run',
      [...scope, `--unit=${unit}`, 'sh', '-c', '"$0" up && exec sleep 60', join(primary, 'scripts/dev.sh')],
      { env: ambient },
    ).catch(() => {});
    await expect
      .poll(() => dev(primary, 'ls').then((result) => /main +simulated /.test(result.stdout)), {
        timeout: 60_000,
        interval: 500,
      })
      .toBe(true);
    await setTimeout(500);
    await exec('systemctl', ['--user', 'stop', `${unit}.scope`]);
    await session;
    expect(await ok(primary, 'ls')).toMatch(/main +simulated /);
  }

  // A user manager that refuses the scope is reported, because the session could then stop the services.
  const runtimeDirectory = join(directory, 'runtime');
  await mkdir(join(runtimeDirectory, 'systemd'), { recursive: true });
  await writeFile(join(runtimeDirectory, 'systemd/private'), '');
  await writeFile(join(directory, 'bin/systemd-run'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const usual = ambient;
  ambient = { ...ambient, XDG_RUNTIME_DIR: runtimeDirectory };
  const degraded = await dev(primary, 'runner', 'restart');
  ambient = usual;
  await rm(join(directory, 'bin/systemd-run'));
  expect(degraded, degraded.stderr).toMatchObject({ code: 0 });
  expect(degraded.stderr).toContain('Warning: systemd could not give the runner its own scope');

  // A copied .env must not give two worktrees one address.
  await ok(other, 'down');
  await rm(join(other, '.local/dev'), { recursive: true });
  await cp(join(primary, '.env'), join(other, '.env'));
  await ok(other, 'up', '--empty');
  expect((await environment(other)).slot).not.toBe((await environment(primary)).slot);
  await ok(other, 'down');
  await ok(other, 'reset', '--empty');
  expect(await readState(other)).toEqual({ seed: 'empty', seeded: false });
}, 150_000);
