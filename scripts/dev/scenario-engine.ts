/** Runs scenarios one step at a time, checks each against the state before it, and records what happened. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { DashboardClient } from './client.ts';
import { RANDOM_SEED } from './dataset.ts';
import { devPaths, DevError, readOptional, type State } from './environment.ts';
import { normalize, observe, type Observation } from './observe.ts';
import { running } from './processes.ts';
import { scenarios, stableId, type Check, type Scenario, type World } from './scenarios.ts';
import { disconnected } from './services.ts';
import { chance, readControl } from './simulator.ts';

const CheckRecord = z.object({ expected: z.string(), met: z.boolean(), observed: z.string() });
const Entry = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('step'),
    scenario: z.string(),
    step: z.number().int(),
    title: z.string(),
    startedAt: z.iso.datetime(),
    /** Absent while a step has not finished, for example because it was interrupted. */
    seconds: z.number().optional(),
    problem: z.string().optional(),
    inputs: z.record(z.string(), z.unknown()).default({}),
    checks: z.array(CheckRecord).default([]),
  }),
  /** Work done in the application or by the runner between steps. Reproducing it needs the same actions. */
  z.object({ kind: z.literal('other-changes'), noticedAt: z.iso.datetime(), changes: z.array(z.string()) }),
  z.object({ kind: z.literal('sample-data'), loadedAt: z.iso.datetime(), preparation: z.enum(['direct', 'workflow']) }),
]);
const Journal = z.object({
  initial: z.object({
    recordedAt: z.iso.datetime(),
    /** Source revision, with `+changes` when files differed from it. */
    revision: z.string(),
    data: z.enum(['reference', 'empty']),
    dataset: z
      .object({ version: z.number(), randomSeed: z.number(), preparation: z.string(), anchor: z.string() })
      .nullable(),
    randomSeed: z.number(),
    records: z.record(z.string(), z.number()),
    /** Digest of the comparable state that `scripts/dev.sh state` prints. Equal digests mean equivalent starts. */
    digest: z.string(),
  }),
  active: z.array(z.object({ scenario: z.string(), next: z.number().int(), memory: z.record(z.string(), z.string()) })),
  history: z.array(Entry),
  /** Digests of the records when they were last looked at. */
  seen: z.record(z.string(), z.string()),
});
type Journal = z.infer<typeof Journal>;

async function readJournal(root: string) {
  const text = await readOptional(devPaths(root).scenarios);
  return text === undefined ? undefined : Journal.parse(JSON.parse(text));
}
async function writeJournal(root: string, journal: Journal) {
  const path = devPaths(root).scenarios;
  await writeFile(`${path}.next`, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
  await rename(`${path}.next`, path);
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
/** Every record under a readable name. Dates of a suite's last run follow from the runs. */
function records(observation: Observation) {
  const all = new Map<string, { id: string; value: unknown }>();
  for (const { lastRun: _, lastRunNumber: __, ...suite } of observation.suites)
    all.set(`suite "${suite.title}" (${suite.id.slice(0, 8)})`, { id: suite.id, value: { ...suite, title: null } });
  for (const run of observation.runs) all.set(`run #${run.number}`, { id: run.id, value: run });
  for (const grading of observation.gradings)
    all.set(`grading by ${grading.graderName || 'anonymous'} (${grading.id.slice(0, 8)})`, {
      id: grading.id,
      value: grading,
    });
  for (const runtime of observation.runtimes)
    all.set(`runtime ${runtime.id.slice(0, 8)}`, {
      id: runtime.id,
      value: { id: runtime.id, connected: runtime.connected },
    });
  return all;
}
const digests = (observation: Observation) =>
  Object.fromEntries([...records(observation)].map(([name, { value }]) => [name, digest(value)]));
function changes(before: Record<string, string>, after: Record<string, string>) {
  return [
    ...Object.keys(after).flatMap((name) =>
      before[name] === undefined ? [`${name} added`] : before[name] === after[name] ? [] : [`${name} changed`],
    ),
    ...Object.keys(before).flatMap((name) => (after[name] === undefined ? [`${name} removed or renamed`] : [])),
  ];
}

type Run = Observation['runs'][number];
/** Whether the runner's normal work explains the difference. It adds results, and never cancels or alters anything. */
function progressed(before: Run, after: Run) {
  const fixed = ({
    state: _,
    startedAt: __,
    finishedAt: ___,
    tasks,
    canGrade: ____,
    preparation: _____,
    attempts,
    ...rest
  }: Run) => ({ ...rest, total: tasks.total, attempts: attempts.map((attempt) => attempt.attemptId) });
  return (
    digest(fixed(before)) === digest(fixed(after)) &&
    after.state !== 'cancelled' &&
    !(before.state === 'running' && after.state === 'queued') &&
    (before.startedAt === null || before.startedAt === after.startedAt) &&
    (before.preparation === null || digest(before.preparation) === digest(after.preparation)) &&
    before.attempts.every(
      (attempt, index) => attempt.state.kind !== 'terminal' || digest(attempt) === digest(after.attempts[index]),
    )
  );
}
/** Records outside the step must be as they were, except that runs in progress may continue. */
export function untouched(before: Observation, after: Observation, touched: string[]): Check {
  const [old, now] = [records(before), records(after)];
  const differences: string[] = [];
  let compared = 0;
  for (const [name, { id, value }] of old) {
    if (touched.includes(id)) continue;
    compared++;
    const current = [...now.values()].find((item) => item.id === id);
    const [run, later] = [before.runs, after.runs].map((list) => list.find((item) => item.id === id));
    const same =
      current !== undefined &&
      (digest(current.value) === digest(value) ||
        (run !== undefined &&
          later !== undefined &&
          ['queued', 'running'].includes(run.state) &&
          progressed(run, later)));
    if (!same) differences.push(name);
  }
  for (const [name, { id }] of now)
    if (!touched.includes(id) && ![...old.values()].some((item) => item.id === id))
      differences.push(`${name} appeared`);
  return {
    expected: 'Everything else is unchanged',
    met: !differences.length,
    observed: differences.length ? differences.join(', ') : `${compared} other records`,
  };
}

async function begin(client: DashboardClient, state: State): Promise<Journal> {
  const { root } = client.environment;
  if (state.reviewer) client.setCookie('vibe_grading_authority', state.reviewer);
  const observation = await observe(client);
  const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: root })).stdout.trim();
  const { suites, runs, gradings, results } = observation;
  return {
    initial: {
      recordedAt: new Date().toISOString(),
      revision: `${await git('rev-parse', 'HEAD')}${(await git('status', '--porcelain')) ? '+changes' : ''}`,
      data: state.seed,
      dataset: state.dataset ?? null,
      randomSeed: state.dataset?.randomSeed ?? RANDOM_SEED,
      records: { suites: suites.length, runs: runs.length, gradings: gradings.length, grades: results.length },
      digest: digest(normalize(observation, state.dataset?.anchor)),
    },
    active: [],
    history: [],
    seen: digests(observation),
  };
}
/** Called when an environment is first ready, and after sample data was added to one in use. */
export async function recordStart(client: DashboardClient, state: State, loaded?: 'direct' | 'workflow') {
  const { root } = client.environment;
  const journal = await readJournal(root);
  if (!journal) return writeJournal(root, await begin(client, state));
  if (!loaded) return;
  await notice(client, state, journal, false);
  journal.history.push({ kind: 'sample-data', loadedAt: new Date().toISOString(), preparation: loaded });
  await writeJournal(root, journal);
}
/** Looks at the current state and, unless told otherwise, records what changed since the last look. */
async function notice(client: DashboardClient, state: State, journal: Journal, record = true) {
  if (state.reviewer) client.setCookie('vibe_grading_authority', state.reviewer);
  const observation = await observe(client);
  const now = digests(observation);
  const found = changes(journal.seen, now);
  if (record && found.length)
    journal.history.push({ kind: 'other-changes', noticedAt: new Date().toISOString(), changes: found });
  journal.seen = now;
  return observation;
}

type Session = {
  client: DashboardClient;
  state: State;
  save: (state: State) => Promise<void>;
  print: (text: string) => void;
};
type Active = Journal['active'][number];
const definition = (name: string): Scenario => {
  const found = scenarios.find((item) => item.name === name);
  if (!found)
    throw new DevError(`Unknown scenario: ${name}. Available: ${scenarios.map((item) => item.name).join(', ')}.`);
  return found;
};
async function world(
  { client, state, save }: Session,
  before: Observation,
  active: Active,
  position: number,
): Promise<World> {
  const { root } = client.environment;
  const seed = state.dataset?.randomSeed ?? RANDOM_SEED;
  // Derived from the position in the history, so the same sequence makes the same choices.
  const key = `${seed} ${position} ${active.scenario} ${active.next}`;
  return {
    root,
    client,
    state,
    save,
    before,
    control: readControl(devPaths(root).control),
    runnerProcess: Boolean(await running(root, 'runner')),
    memory: active.memory,
    pick: (items, purpose) => items[Math.floor(chance(key, purpose) * items.length)]!,
    requestId: stableId(`00000000-0000-4000-8000-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`, 0),
  };
}

export function listScenarios(print: (text: string) => void) {
  for (const scenario of scenarios) {
    print(`${scenario.name}\n  ${scenario.summary}\n  Needs: ${scenario.prerequisites}`);
    scenario.steps.forEach((step, index) => print(`  ${index + 1}. ${step.title}`));
  }
}

export async function runScenario(session: Session, name: string, all: boolean) {
  definition(name);
  const journal = (await readJournal(session.client.environment.root)) ?? (await begin(session.client, session.state));
  if (journal.active.some((active) => active.scenario === name))
    throw new DevError(`${name} is already in progress. Continue with scripts/dev.sh scenario next ${name}.`);
  const active: Active = { scenario: name, next: 0, memory: {} };
  let met = await advance(session, journal, active);
  while (all && journal.active.includes(active)) met = (await advance(session, journal, active)) && met;
  return met;
}

export async function nextStep(session: Session, name: string | undefined) {
  const journal = await readJournal(session.client.environment.root);
  if (name) definition(name);
  const active = name ? journal?.active.filter((item) => item.scenario === name) : journal?.active;
  if (!journal || !active?.length)
    throw new DevError(
      `${name ?? 'No scenario'} is ${name ? 'not ' : ''}in progress. Start one with scripts/dev.sh scenario run <name>.`,
    );
  if (active.length > 1)
    throw new DevError(
      `Several scenarios are in progress. Name one: ${active.map((item) => item.scenario).join(', ')}.`,
    );
  return advance(session, journal, active[0]!);
}

/** An interrupted step is judged against the state it started from, which another step would change. */
const needNoneUnfinished = (journal: Journal, scenario: Scenario) =>
  journal.history.flatMap((entry) =>
    entry.kind === 'step' && entry.seconds === undefined && entry.scenario !== scenario.name
      ? [`"${entry.title}" was interrupted. Finish it with scripts/dev.sh scenario next ${entry.scenario}.`]
      : [],
  );
async function advance(session: Session, journal: Journal, active: Active) {
  const { root } = session.client.environment;
  const { print } = session;
  const scenario = definition(active.scenario);
  const step = scenario.steps[active.next]!;
  const interrupted = journal.history.findIndex(
    (entry) =>
      entry.kind === 'step' &&
      entry.scenario === active.scenario &&
      entry.step === active.next + 1 &&
      entry.seconds === undefined,
  );
  // Its own unfinished work would otherwise look like someone else's.
  const observed = await notice(session.client, session.state, journal, interrupted < 0);
  // A step that was interrupted is still judged against the state it started from.
  const baseline = `${devPaths(root).scenarios}.before`;
  const kept = interrupted < 0 ? undefined : await readOptional(baseline);
  const start =
    kept === undefined
      ? { before: observed, control: readControl(devPaths(root).control) }
      : (JSON.parse(kept) as Pick<World, 'before' | 'control'>);
  const { before } = start;
  const position =
    interrupted < 0
      ? journal.history.filter((entry) => entry.kind === 'step').length
      : journal.history.slice(0, interrupted).filter((entry) => entry.kind === 'step').length;
  const current = await world(session, before, active, position);
  if (scenario.controlsNetwork) current.control = start.control;
  const missing = [...needNoneUnfinished(journal, scenario), ...step.needs(current)];
  if (missing.length) {
    if (interrupted < 0 && !journal.active.includes(active)) await writeJournal(root, journal);
    throw new DevError(
      `${scenario.name} cannot continue with "${step.title}" yet. Nothing was changed.\n${missing.map((need) => `  - ${need}`).join('\n')}`,
    );
  }
  const entry: Extract<z.infer<typeof Entry>, { kind: 'step' }> = {
    kind: 'step',
    scenario: scenario.name,
    step: active.next + 1,
    title: step.title,
    startedAt: new Date().toISOString(),
    inputs: {},
    checks: [],
  };
  if (interrupted < 0) journal.history.push(entry);
  else journal.history[interrupted] = entry;
  if (!journal.active.includes(active)) journal.active.push(active);
  if (kept === undefined) await writeFile(baseline, JSON.stringify(start), { mode: 0o600 });
  await writeJournal(root, journal);
  const started = performance.now();
  try {
    const effect = await step.act(current);
    const after = await observe(session.client);
    entry.checks = [...effect.expect(after), untouched(before, after, effect.touched)];
    entry.inputs = effect.inputs;
    journal.seen = digests(after);
  } catch (error) {
    entry.problem = error instanceof DevError ? error.message : 'The step stopped unexpectedly.';
    await writeJournal(root, journal);
    throw error;
  }
  entry.seconds = Math.round((performance.now() - started) / 100) / 10;
  active.next++;
  if (active.next === scenario.steps.length) journal.active.splice(journal.active.indexOf(active), 1);
  await writeJournal(root, journal);
  print(`${scenario.name}, step ${entry.step} of ${scenario.steps.length}: ${step.title} (${entry.seconds} seconds)`);
  printChecks(print, entry.checks);
  const following = scenario.steps[active.next];
  print(
    following
      ? `Next: ${following.title}. Run scripts/dev.sh scenario next ${scenario.name}.`
      : `${scenario.name} is complete.`,
  );
  return entry.checks.every((check) => check.met);
}
function printChecks(print: (text: string) => void, checks: Check[]) {
  for (const { expected, met, observed } of checks)
    print(`  ${met ? 'as expected' : 'DIFFERENT'}: ${expected} (${observed})`);
}

/** Works without running services, but then only from the record. */
export async function showStatus(root: string, session: Session | undefined, print: (text: string) => void) {
  const journal = await readJournal(root);
  const dashboard = await running(root, 'dashboard');
  const control = readControl(devPaths(root).control);
  if (!dashboard) print('The environment is stopped.');
  else {
    print(
      `Mode: ${dashboard.mode}. Runner: ${(await running(root, 'runner')) ? 'running' : 'stopped'}${disconnected(root, dashboard.mode) ? ', disconnected from the dashboard' : ''}.`,
    );
    if (control.failing.length) print(`Simulated provider errors: ${control.failing.join(', ')}.`);
    if (control.held.length) print(`Simulated answers held back: ${control.held.length} attempts.`);
  }
  if (!journal?.active.length) print('No scenario is in progress.');
  // Status only looks. What changed is recorded by the next step.
  const before = session && journal ? await notice(session.client, session.state, structuredClone(journal)) : undefined;
  for (const active of journal?.active ?? []) {
    const scenario = definition(active.scenario);
    const step = scenario.steps[active.next]!;
    print(`\n${scenario.name}: ${active.next} of ${scenario.steps.length} steps done`);
    const last = journal?.history.findLast((entry) => entry.kind === 'step' && entry.scenario === scenario.name);
    if (last?.kind === 'step') {
      print(
        `Step ${last.step}: ${last.title}${last.seconds === undefined ? ` (not finished${last.problem ? `: ${last.problem}` : ''})` : ''}`,
      );
      printChecks(print, last.checks);
    }
    print(`Next: ${step.title}`);
    if (before && session && dashboard?.mode !== 'live') {
      const missing = [
        ...needNoneUnfinished(journal!, scenario),
        ...step.needs(await world(session, before, active, 0)),
      ];
      for (const need of missing) print(`  needs: ${need}`);
      if (!missing.length) print(`  ready: scripts/dev.sh scenario next ${scenario.name}`);
    }
  }
  const last = journal?.history.findLast((entry) => entry.kind === 'step' && entry.seconds !== undefined);
  if (last?.kind === 'step' && !journal?.active.some((active) => active.scenario === last.scenario)) {
    print(`\nLast completed: ${last.scenario}, step ${last.step}: ${last.title}`);
    printChecks(print, last.checks);
  }
}

export async function showHistory(root: string, json: boolean, print: (text: string) => void) {
  const journal = await readJournal(root);
  if (!journal) throw new DevError('Nothing is recorded yet. Start the environment with scripts/dev.sh up.');
  const { initial, history } = journal;
  if (json) return print(JSON.stringify({ initial, history }, null, 2));
  const { dataset } = initial;
  print(`Initial state, ${initial.recordedAt}`);
  print(`  Source revision: ${initial.revision}`);
  print(
    `  Data: ${dataset ? `sample data version ${dataset.version}, ${dataset.preparation} preparation, dated from ${dataset.anchor}` : 'empty'}`,
  );
  print(`  Random seed: ${initial.randomSeed}`);
  print(
    `  Records: ${Object.entries(initial.records)
      .map(([name, count]) => `${count} ${name}`)
      .join(', ')} (digest ${initial.digest})`,
  );
  history.forEach((entry, index) => {
    if (entry.kind === 'sample-data')
      return print(`${index + 1}. ${entry.loadedAt}  Sample data loaded (${entry.preparation})`);
    if (entry.kind === 'other-changes') {
      print(
        `${index + 1}. ${entry.noticedAt}  Changed outside scenario steps. Repeating this sequence needs the same actions:`,
      );
      for (const change of entry.changes) print(`     ${change}`);
      return;
    }
    const differences = entry.checks.filter((check) => !check.met).length;
    const result =
      entry.seconds === undefined
        ? 'not finished'
        : `${entry.seconds} seconds, ${differences ? `${differences} of ${entry.checks.length} expectations differ` : `all ${entry.checks.length} expectations met`}`;
    print(`${index + 1}. ${entry.startedAt}  ${entry.scenario} ${entry.step}: ${entry.title} (${result})`);
    print(`     ${JSON.stringify(entry.inputs)}`);
  });
}
