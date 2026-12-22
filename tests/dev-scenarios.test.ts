import { afterAll, beforeAll, expect, test } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { DashboardClient } from '../scripts/dev/client.ts';
import { readControl } from '../scripts/dev/simulator.ts';
import { devPaths, readEnvironment } from '../scripts/dev/environment.ts';
import { ConfiguredRunView } from '../packages/contracts/src/configured-runs.ts';
import { DashboardRuns } from '../packages/contracts/src/dashboard.ts';
import { copyRepository } from './dev-copies.ts';
import type { Observation } from '../scripts/dev/observe.ts';
import { untouched } from '../scripts/dev/scenario-engine.ts';
import { runs, suites } from '../scripts/dev/dataset.ts';
import { RatingControl, SuiteList, SuiteView, TaskKind } from '../packages/contracts/src/suites.ts';

/** One environment is loaded directly and the other prepared by the real runner. Both then run scenarios. */
let directory: string;
let direct: string;
let workflow: string;
async function dev(root: string, ...args: string[]) {
  return promisify(execFile)(join(root, 'scripts/dev.sh'), args, { maxBuffer: 20_000_000 }).then(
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
  expect(result, result.stdout + result.stderr).toMatchObject({ code: 0 });
  expect(result.stdout).not.toContain('DIFFERENT');
  return result.stdout;
}
const scenario = (root: string, command: string) => ok(root, 'scenario', ...command.split(' '));
const Comparable = z.object({
  runs: z.array(
    z.object({
      number: z.number(),
      state: z.string(),
      attempts: z.array(
        z.object({ state: z.object({ kind: z.string(), outcome: z.object({ kind: z.string() }).optional() }) }),
      ),
    }),
  ),
  results: z.array(z.unknown()),
});
const state = async (root: string) => Comparable.parse(JSON.parse(await ok(root, 'state')));
/** A step with an unmet prerequisite explains it and changes nothing. */
async function refused(root: string, command: string, reason: string) {
  const before = await ok(root, 'state');
  const result = await dev(root, 'scenario', ...command.split(' '));
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Nothing was changed');
  expect(result.stderr).toContain(reason);
  expect(await ok(root, 'state')).toBe(before);
}
const History = z.object({
  initial: z.object({
    revision: z.string(),
    randomSeed: z.number(),
    digest: z.string(),
    dataset: z.object({ version: z.number(), preparation: z.string() }),
  }),
  history: z.array(z.looseObject({ kind: z.string() })),
});
const history = async (root: string) => History.parse(JSON.parse(await ok(root, 'scenario', 'history', '--json')));

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'vibe scenarios '));
  direct = join(directory, 'direct');
  workflow = join(directory, 'workflow');
  const portBase = await copyRepository(direct, { workflow });
  await mkdir(join(direct, '.local'));
  await writeFile(join(direct, '.local/dev.json'), JSON.stringify({ portBase, maxSlots: 3 }));
  const started = await Promise.all([dev(direct, 'up'), dev(workflow, 'up', '--workflow')]);
  for (const result of started) expect(result, result.stderr).toMatchObject({ code: 0 });
}, 420_000);
afterAll(async () => {
  await Promise.all([direct, workflow].map((root) => dev(root, 'down')));
  await rm(directory, { recursive: true, force: true });
}, 120_000);

test('loading directly and working through the application give the same observable state', async () => {
  const [loaded, worked] = await Promise.all([ok(direct, 'state'), ok(workflow, 'state')]);
  expect(loaded).toBe(worked);
  const [a, b] = await Promise.all([history(direct), history(workflow)]);
  expect(a.initial.digest).toBe(b.initial.digest);
  expect([a.initial.dataset.preparation, b.initial.dataset.preparation]).toEqual(['direct', 'workflow']);

  // The dataset covers what the application can hold, so the comparison above does too.
  const tasks = suites.flatMap((suite) =>
    suite.versions.flatMap((version) => version.definition.categories.flatMap((category) => category.tasks)),
  );
  expect(new Set(tasks.map((task) => task.kind))).toEqual(new Set(TaskKind.options));
  const controls = suites.flatMap((suite) =>
    suite.versions.flatMap((version) => version.definition.evaluation.criteria.map((criterion) => criterion.control)),
  );
  expect(new Set(controls)).toEqual(new Set(RatingControl.options));
  const observed = Comparable.parse(JSON.parse(loaded));
  expect(observed.runs).toHaveLength(runs.length);
  expect(new Set(observed.runs.map((run) => run.state))).toEqual(new Set(['done', 'failed', 'cancelled']));
  expect(
    new Set(observed.runs.flatMap((run) => run.attempts.flatMap((attempt) => attempt.state.outcome?.kind ?? []))),
  ).toEqual(new Set(['completed', 'failed', 'skipped']));
}, 60_000);

test('scenarios compose in different orders from either start', async () => {
  const before = await state(direct);
  await Promise.all([
    // Results are produced during an outage, then the provider and the suite change around it.
    (async () => {
      await scenario(direct, 'run arriving-results');
      expect((await dev(direct, 'scenario', 'run', 'arriving-results')).stderr).toContain('already in progress');
      await scenario(direct, 'run runner-outage');
      expect(await ok(direct, 'scenario', 'status')).toContain('disconnected from the dashboard');
      expect((await dev(direct, 'scenario', 'next')).stderr).toContain('Several scenarios');
      expect(await scenario(direct, 'next arriving-results')).toContain('6 of 6 saved');
      await scenario(direct, 'run execution-failure');
      await refused(direct, 'next execution-failure', 'scenario next runner-outage');
      await scenario(direct, 'run partial-grading --all');
      expect(await scenario(direct, 'next runner-outage')).toContain('appears exactly once (6 of 6)');
      await scenario(direct, 'next execution-failure');
      await scenario(direct, 'run suite-edit --all');
      await scenario(direct, 'next execution-failure');
      await scenario(direct, 'run credential-revocation --all');
      await scenario(direct, 'run suite-edit --all');
    })(),
    // The credential is revoked while a run is half delivered. A run queued meanwhile waits for the new pairing.
    (async () => {
      await scenario(workflow, 'run suite-edit');
      await scenario(workflow, 'run arriving-results');
      expect(await scenario(workflow, 'run credential-revocation')).toContain('in progress, ends');
      await refused(workflow, 'run runner-outage', 'not paired');
      expect(await scenario(workflow, 'next arriving-results')).toContain('had already ended');
      await scenario(workflow, 'next suite-edit');
      await scenario(workflow, 'next credential-revocation');
      await scenario(workflow, 'run arriving-results --all');
      await scenario(workflow, 'run partial-grading');
      await scenario(workflow, 'run runner-outage');
      // Services and data survive a restart in the middle of an outage.
      await ok(workflow, 'down');
      expect((await dev(workflow, 'up')).stderr).toContain('a scenario has disconnected it');
      await scenario(workflow, 'next partial-grading');
      await scenario(workflow, 'next runner-outage');
      await scenario(workflow, 'run execution-failure --all');
    })(),
  ]);
  for (const [root, added] of [
    [direct, 3],
    [workflow, 4],
  ] as const) {
    const after = await state(root);
    expect(
      after.runs.slice(0, before.runs.length).filter((run, index) => run.state !== before.runs[index]?.state),
    ).toEqual([]);
    expect(after.runs).toHaveLength(before.runs.length + added);
    expect(after.results.length).toBeGreaterThan(before.results.length);
    expect(await ok(root, 'scenario', 'status')).toContain('No scenario is in progress');
  }
}, 300_000);

test('an interrupted step continues where it stopped', async () => {
  const child = execFile(join(direct, 'scripts/dev.sh'), ['scenario', 'run', 'runner-outage']);
  const exited = new Promise((done) => child.once('exit', done));
  await expect
    .poll(async () => readControl(devPaths(direct).control).link, { timeout: 20_000, interval: 50 })
    .toBe('down');
  child.kill('SIGKILL');
  await exited;
  expect(await ok(direct, 'scenario', 'status')).toContain('not finished');
  await refused(direct, 'run partial-grading', 'scenario next runner-outage');
  expect(await scenario(direct, 'next runner-outage')).toContain('step 1 of 2');
  await scenario(direct, 'run partial-grading --all');

  // Someone's own runs of the same tasks, queued ahead of a scenario's, are never held back.
  const client = new DashboardClient((await readEnvironment(direct, direct))!);
  const [latest] = await client.get('/api/dashboard/runs', DashboardRuns);
  const own: string[] = [];
  for (const { suiteId } of await client.get('/api/suites', SuiteList)) {
    const { content, assessment } = await client.get(`/api/suites/${suiteId}`, SuiteView);
    if (assessment.kind !== 'ready') continue;
    const tasks = content.definition.categories
      .flatMap((category) => category.tasks)
      .filter((task) => task.kind !== 'browser-scenario')
      .slice(0, 3);
    const run = await client.post('/api/configured-runs', ConfiguredRunView, {
      requestId: crypto.randomUUID(),
      contentId: content.contentId,
      runtimeId: latest!.runtimeId,
      selection: { kind: 'subset', categoryIds: [], taskIds: tasks.map((task) => task.id) },
      entrants: latest!.entrants.slice(0, 1),
      source: 'live',
    });
    own.push(run.runId);
  }
  expect(own.length).toBeGreaterThan(1);
  expect(await scenario(direct, 'run arriving-results')).toContain('The run waits until the runner is free');
  await scenario(direct, 'next runner-outage');
  const states = async () =>
    (await client.get('/api/dashboard/runs', DashboardRuns))
      .filter((run) => own.includes(run.id))
      .map((run) => ['queued', 'running'].includes(run.state));
  await expect.poll(states, { timeout: 60_000, interval: 500 }).toEqual(own.map(() => false));
  await scenario(direct, 'next arriving-results');
}, 180_000);

test('unrelated runs may progress during a step, but not be cancelled or lose results', () => {
  const attempt = (id: string, kind: string) => ({ attemptId: id, state: { kind } });
  const run = (state: string, attempts: unknown[], rest = {}) => ({
    id: 'run',
    number: 1,
    state,
    title: 'Suite',
    startedAt: null,
    finishedAt: null,
    canGrade: false,
    preparation: null,
    tasks: { total: 2, ran: 0, passed: 0 },
    attempts,
    ...rest,
  });
  const look = (value: unknown) =>
    ({ suites: [], gradings: [], results: [], runtimes: [], runs: [value] }) as unknown as Observation;
  const met = (before: unknown, after: unknown) => untouched(look(before), look(after), []).met;
  const queued = run('queued', [attempt('a', 'queued'), attempt('b', 'queued')]);
  const running = run('running', [attempt('a', 'terminal'), attempt('b', 'queued')], { startedAt: 'now' });
  expect(met(queued, running)).toBe(true);
  expect(met(running, run('done', [attempt('a', 'terminal'), attempt('b', 'terminal')], { startedAt: 'now' }))).toBe(
    true,
  );
  expect(met(queued, run('cancelled', queued.attempts))).toBe(false);
  expect(met(running, run('running', [attempt('a', 'queued'), attempt('b', 'queued')], { startedAt: 'now' }))).toBe(
    false,
  );
  expect(met(queued, { ...queued, title: 'Other' })).toBe(false);
  expect(met(run('done', []), run('failed', []))).toBe(false);
});

test('the history identifies its start, its steps, and work done outside them', async () => {
  const client = new DashboardClient((await readEnvironment(direct, direct))!);
  const [latest] = await client.get('/api/dashboard/runs', DashboardRuns);
  const { snapshot } = await client.get(`/api/configured-runs/${latest!.id}`, ConfiguredRunView);
  await client.post('/api/configured-runs', ConfiguredRunView, {
    requestId: crypto.randomUUID(),
    contentId: snapshot.content.contentId,
    runtimeId: snapshot.runtimeId,
    selection: { kind: 'all' },
    entrants: snapshot.entrants,
    source: 'live',
  });
  await scenario(direct, 'run partial-grading --all');
  const recorded = await history(direct);
  expect(recorded.initial).toMatchObject({ randomSeed: 59, dataset: { version: 1 } });
  expect(recorded.initial.revision).toMatch(/^[a-f0-9]{40}/);
  const added = latest!.number + 1;
  expect(recorded.history).toContainEqual(
    expect.objectContaining({ kind: 'other-changes', changes: [`run #${added} added`] }),
  );
  const steps = recorded.history.filter((entry) => entry.kind === 'step');
  expect(steps.at(-1)).toMatchObject({
    scenario: 'partial-grading',
    step: 2,
    inputs: expect.any(Object),
    seconds: expect.any(Number),
    startedAt: expect.any(String),
  });
  // A refused step leaves no entry.
  expect(steps.every((step) => Array.isArray(step.checks) && step.checks.length > 0)).toBe(true);
}, 60_000);
