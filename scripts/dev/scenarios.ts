/**
 * The scenarios. Each step changes the current state through the application or a simulated external
 * system, and says what it expects given the state it found. scenario-engine.ts runs and records them.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { z } from 'zod';
import type { ConfiguredRunView } from '../../packages/contracts/src/configured-runs.ts';
import { ConfiguredRunView as RunSchema, type Entrant } from '../../packages/contracts/src/configured-runs.ts';
import { DashboardRuns, DashboardRuntimes } from '../../packages/contracts/src/dashboard.ts';
import { SuiteView, TaskId } from '../../packages/contracts/src/suites.ts';
import { GradingOverview } from '../../packages/contracts/src/blind-grading.ts';
import { DashboardClient } from './client.ts';
import { withDatabase } from './database.ts';
import { judge, SAMPLE_REPOSITORY } from './dataset.ts';
import { devPaths, DevError, type State } from './environment.ts';
import type { Observation } from './observe.ts';
import { running, stopService } from './processes.ts';
import { readCards, realWorkflows } from './seed.ts';
import { readRunner, runnerCredentials, startRunner } from './services.ts';
import { chance, readControl, simulatedModels, writeControl, type Control, type HarnessName } from './simulator.ts';

export type World = {
  root: string;
  client: DashboardClient;
  state: State;
  save: (state: State) => Promise<void>;
  /** The application's state when the step was requested. */
  before: Observation;
  control: Control;
  runnerProcess: boolean;
  /** What earlier steps of this scenario left for later ones. */
  memory: Record<string, string>;
  /** Repeatable choices and IDs for this step. */
  pick: <T>(items: T[], purpose: string) => T;
  requestId: string;
};
export type Check = { expected: string; met: boolean; observed: string };
/** IDs of the records the step was meant to change or add. All others must stay as they were. */
export type Effect = { touched: string[]; inputs: Record<string, unknown>; expect: (after: Observation) => Check[] };
export type Step = { title: string; needs: (world: World) => string[]; act: (world: World) => Promise<Effect> };
export type Scenario = {
  name: string;
  summary: string;
  prerequisites: string;
  steps: Step[] /** An interrupted step may already have changed the network it checks for. */;
  controlsNetwork?: true;
};

const check = (expected: string, met: boolean, observed: string): Check => ({ expected, met, observed });
const unfinished = (run: { state: string }) => ['queued', 'running'].includes(run.state);
type Run = Observation['runs'][number];
const delivered = (run: Run) => run.attempts.filter((attempt) => attempt.state.kind === 'terminal');
const describe = (run: Run | undefined) =>
  run
    ? `run #${run.number} is ${run.state} with ${delivered(run).length} of ${run.attempts.length} results`
    : 'the run is missing';
const runtimeOf = (world: World) => world.before.runtimes.find((runtime) => runtime.id === world.state.runtimeId);
const runOf = (observation: Observation, id: string | undefined) => observation.runs.find((run) => run.id === id);

const RECONNECT = 'The runner is disconnected. Reconnect it with scripts/dev.sh scenario next runner-outage.';
const needPaired = (world: World) =>
  runtimeOf(world)?.connected
    ? []
    : [
        'The runner is not paired. Pair it with scripts/dev.sh scenario next credential-revocation, or scripts/dev.sh runner start.',
      ];
const needWorkingRunner = (world: World) => [
  ...needPaired(world),
  ...(world.runnerProcess ? [] : ['The runner is stopped. Start it with scripts/dev.sh runner start.']),
  ...(world.control.link === 'up' ? [] : [RECONNECT]),
];
const needIdle = (world: World) => {
  const waiting = world.before.runs.filter((run) => run.runtimeId === world.state.runtimeId && unfinished(run));
  if (!waiting.length) return [];
  const held = world.control.held.length ? ' scripts/dev.sh scenario next arriving-results delivers held results.' : '';
  return [
    `The runner still has work: ${waiting.map((run) => `#${run.number}`).join(', ')}. Let it finish, or cancel it in Runs.${held}`,
  ];
};

/** Suites whose materials exist offline. */
const usable = (world: World) =>
  world.before.suites.flatMap((suite) => {
    const content = suite.history.find((item) => item.contentId === suite.current);
    return content &&
      suite.ready === 'ready' &&
      (content.definition.materials.kind === 'none' || content.definition.materials.url === SAMPLE_REPOSITORY)
      ? [{ suite, content }]
      : [];
  });
const NO_SUITE = 'No suite is ready to run offline. Load one with scripts/dev.sh seed, or create one in Suites.';
function selectWork(world: World) {
  const candidates = usable(world).flatMap(({ suite, content }) => {
    // Browser tasks need a starting page, which only some suites declare.
    const tasks = content.definition.categories
      .flatMap((category) => category.tasks)
      .filter((task) => task.kind !== 'browser-scenario');
    return tasks.length > 1 ? [{ suite, content, tasks }] : [];
  });
  return candidates.length ? world.pick(candidates, 'suite') : undefined;
}
const entrant = (id: string, model: string, timeoutMs: number): z.input<typeof Entrant> => ({
  id,
  harness: simulatedModels.find((item) => item.id === model)!.harness,
  model,
  settings: { timeoutMs },
});
/** One model from each of these harnesses that can do every task. */
function models(world: World, tasks: { kind: string }[], harnesses: HarnessName[]) {
  return harnesses.flatMap((harness) => {
    const able = simulatedModels.filter(
      (model) => model.harness === harness && !tasks.some((task) => model.fails[task.kind]),
    );
    return able.length ? [world.pick(able, harness).id] : [];
  });
}

async function until(done: () => Promise<boolean>, seconds: number, problem: string) {
  const deadline = Date.now() + seconds * 1000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new DevError(`${problem} Check scripts/dev.sh logs runner, then retry this step.`);
    await setTimeout(200);
  }
}
const summary = async (world: World, id: string) =>
  (await world.client.get('/api/dashboard/runs', DashboardRuns)).find((run) => run.id === id);
const terminal = async (world: World, id: string) =>
  (await world.client.get(`/api/configured-runs/${id}`, RunSchema)).attempts
    .filter((attempt) => attempt.state.kind === 'terminal')
    .map((attempt) => attempt.attemptId as string);
const presence = async (world: World) =>
  (await world.client.get('/api/dashboard/runtimes', DashboardRuntimes)).find(
    (runtime) => runtime.id === world.state.runtimeId,
  )?.state ?? 'missing';
/** Attempts the runner has finished and saved, whether or not the dashboard has them. */
async function saved(world: World, runId: string) {
  const configuration = await readRunner(world.root);
  if (!configuration) return [];
  const directory = join(
    devPaths(world.root).runner,
    'installations',
    configuration.installationId,
    configuration.runtimeId,
    'work',
    runId,
  );
  const names = await readdir(directory, { recursive: true }).catch(() => []);
  return names.filter((name) => name.endsWith('/terminal.json')).map((name) => name.split('/')[0]!);
}
const setControl = (world: World, change: Partial<Control>) => {
  const path = devPaths(world.root).control;
  writeControl(path, { ...readControl(path), ...change });
};
/** Results that had arrived before must still be there, unchanged. */
function kept(before: Run | undefined, after: Run | undefined) {
  const same = (before ? delivered(before) : []).every(
    (attempt) =>
      JSON.stringify(after?.attempts.find((item) => item.attemptId === attempt.attemptId)) === JSON.stringify(attempt),
  );
  return check(
    'Results that had already arrived are unchanged',
    same,
    same ? `${before ? delivered(before).length : 0} kept` : 'some differ',
  );
}

const runnerOutage: Scenario = {
  name: 'runner-outage',
  summary: 'The runner loses its network, keeps working, and delivers its results when the network returns.',
  prerequisites: 'A paired, running runner.',
  controlsNetwork: true,
  steps: [
    {
      title: 'The runner loses its network',
      needs: needWorkingRunner,
      async act(world) {
        setControl(world, { link: 'down' });
        // Requests that were already in flight end first.
        await setTimeout(600);
        // The dashboard waits 30 seconds before it calls a runner offline. This moves the last contact back instead.
        const aged = 31;
        await withDatabase(world.root, (pool) =>
          pool.query(
            'UPDATE runtime_presence SET last_seen=clock_timestamp()-make_interval(secs => $2) WHERE runtime_id=$1',
            [world.state.runtimeId, aged],
          ),
        );
        await setTimeout(2_500);
        const state = await presence(world);
        const alive = Boolean(await running(world.root, 'runner'));
        return {
          touched: [world.state.runtimeId!],
          inputs: { skippedSeconds: aged },
          expect: () => [
            check('Runtimes shows the runner offline', state === 'offline', state),
            check('The runner itself keeps running', alive, alive ? 'running' : 'stopped'),
          ],
        };
      },
    },
    {
      title: 'The network returns',
      needs: (world) => (world.control.link === 'down' ? [] : ['The network is already up.']),
      async act(world) {
        const active = world.before.runs.filter(
          (run) => run.runtimeId === world.state.runtimeId && run.state === 'running',
        );
        const offline = new Map<string, string[]>();
        for (const run of active) offline.set(run.id, await saved(world, run.id));
        setControl(world, { link: 'up' });
        const reachable = world.runnerProcess && runtimeOf(world)?.connected;
        // The runner waits up to a minute between attempts after a long outage.
        if (reachable) {
          await until(async () => (await presence(world)) !== 'offline', 90, 'The runner did not reconnect.');
          for (const [id, attempts] of offline)
            await until(
              async () => {
                const arrived = await terminal(world, id);
                return attempts.every((attempt) => arrived.includes(attempt));
              },
              90,
              'Saved results did not arrive.',
            );
        }
        const state = await presence(world);
        return {
          touched: [world.state.runtimeId!, ...active.map((run) => run.id)],
          inputs: {
            savedResults: Object.fromEntries(active.map((run) => [`#${run.number}`, offline.get(run.id)?.length ?? 0])),
          },
          expect: (after) => [
            reachable
              ? check('Runtimes shows the runner online', state !== 'offline', state)
              : check('The runner stays offline because it is stopped or not paired', state === 'offline', state),
            ...active.flatMap((run) => {
              const now = runOf(after, run.id);
              const attempts = offline.get(run.id) ?? [];
              const arrived = attempts.filter(
                (id) =>
                  now?.attempts.filter((attempt) => attempt.attemptId === id && attempt.state.kind === 'terminal')
                    .length === 1,
              );
              return [
                ...(reachable
                  ? [
                      check(
                        `Every result run #${run.number} saved during the outage appears exactly once`,
                        arrived.length === attempts.length,
                        `${arrived.length} of ${attempts.length}`,
                      ),
                    ]
                  : []),
                kept(run, now),
              ];
            }),
          ],
        };
      },
    },
  ],
};

const arrivingResults: Scenario = {
  name: 'arriving-results',
  summary: 'A new run delivers its first results, waits for you to look, then delivers the rest.',
  prerequisites:
    'A paired runner and a suite that is ready to run. The run waits in the queue while the runner is away or busy.',
  steps: [
    {
      title: 'A run is queued and its first results arrive',
      needs: (world) => [...needPaired(world), ...(selectWork(world) ? [] : [NO_SUITE])],
      async act(world) {
        const { suite, content, tasks: all } = selectWork(world)!;
        const tasks = all.slice(0, 3);
        const chosen = models(world, tasks, ['codex', 'claude']);
        // Answers can be held for this long before they count as timeouts.
        const entrants = chosen.map((model, index) => entrant(stableId(world.requestId, index), model, 3_600_000));
        // The runner may take the run before its attempts are known here.
        setControl(world, { onlyRuns: world.before.runs.map((run) => run.id) });
        const run = await world.client.post('/api/configured-runs', RunSchema, {
          requestId: world.requestId,
          contentId: content.contentId,
          runtimeId: world.state.runtimeId,
          selection: { kind: 'subset', categoryIds: [], taskIds: tasks.map((task) => task.id) },
          entrants,
          source: 'live',
        });
        world.memory.run = run.runId;
        setControl(world, {
          onlyRuns: null,
          held: run.attempts.filter((attempt) => attempt.taskId !== tasks[0]!.id).map((attempt) => attempt.attemptId),
        });
        const free = !needWorkingRunner(world).length && !needIdle(world).length;
        if (free)
          await until(
            async () => (await terminal(world, run.runId)).length >= chosen.length,
            60,
            'The first results did not arrive.',
          );
        return {
          touched: [run.runId],
          inputs: {
            suite: suite.title,
            contentId: content.contentId,
            tasks: tasks.map((task) => task.title),
            models: chosen,
            held: tasks.slice(1).map((task) => task.title),
          },
          expect: (after) => {
            const now = runOf(after, run.runId);
            return [
              check(
                'Runs lists one new run',
                after.runs.length === world.before.runs.length + 1,
                `${after.runs.length - world.before.runs.length} new`,
              ),
              free
                ? check(
                    `Results for ${tasks[0]!.title} have arrived and the rest are pending`,
                    now?.state === 'running' && delivered(now).length === chosen.length,
                    describe(now),
                  )
                : check('The run waits until the runner is free and connected', now?.state === 'queued', describe(now)),
            ];
          },
        };
      },
    },
    {
      title: 'The remaining results are produced',
      needs(world) {
        const run = runOf(world.before, world.memory.run);
        if (!run || !unfinished(run)) return [];
        if (run.state === 'running' && world.control.link === 'down')
          return world.runnerProcess ? [] : ['The runner is stopped. Start it with scripts/dev.sh runner start.'];
        const ahead = world.before.runs.filter(
          (item) => item.number < run.number && item.runtimeId === run.runtimeId && unfinished(item),
        );
        return [
          ...needWorkingRunner(world),
          ...(ahead.length
            ? [
                `The runner is busy with ${ahead.map((item) => `#${item.number}`).join(', ')}. Let it finish, or cancel it in Runs.`,
              ]
            : []),
        ];
      },
      async act(world) {
        const id = world.memory.run!;
        const run = runOf(world.before, id);
        setControl(world, { held: [], onlyRuns: null });
        const total = run?.attempts.length ?? 0;
        const stopped = !run || !unfinished(run);
        const offline = !stopped && world.control.link === 'down';
        if (offline)
          await until(async () => (await saved(world, id)).length === total, 60, 'The runner did not finish its work.');
        else if (!stopped)
          await until(
            async () => !unfinished((await summary(world, id)) ?? { state: 'missing' }),
            120,
            'The run did not finish.',
          );
        const local = (await saved(world, id)).length;
        return {
          touched: [id],
          inputs: { runId: id },
          expect: (after) => {
            const now = runOf(after, id);
            const everything = `Every one of the ${total} attempts has exactly one result`;
            return [
              stopped
                ? check(
                    'The run had already ended, so nothing else arrives',
                    JSON.stringify(now) === JSON.stringify(run),
                    describe(now),
                  )
                : offline
                  ? check(
                      'The runner saved every result, and the dashboard shows none of the new ones until the network returns',
                      local === total && JSON.stringify(now) === JSON.stringify(run),
                      `${local} of ${total} saved; ${describe(now)}`,
                    )
                  : check(
                      everything,
                      now !== undefined &&
                        !unfinished(now) &&
                        delivered(now).length === total &&
                        now.attempts.length === total,
                      describe(now),
                    ),
              kept(run, now),
            ];
          },
        };
      },
    },
  ],
};

const partialGrading: Scenario = {
  name: 'partial-grading',
  summary: 'A second person grades about half of a run and submits it unfinished.',
  prerequisites: 'A run with completed results.',
  steps: [
    {
      title: 'A grader judges about half of the results',
      needs: (world) =>
        world.before.runs.some((run) => run.canGrade)
          ? []
          : ['No run has completed results. Load some with scripts/dev.sh seed, or run a suite.'],
      async act(world) {
        const run = world.before.runs.filter((item) => item.canGrade).at(-1)!;
        const { reviewId } = (await summary(world, run.id))!;
        const work = realWorkflows(world.client);
        const grader = world.pick(['Priya', 'Mateus', 'Aiko'], 'grader');
        const session = await work.startGrading({ reviewId, requestId: world.requestId, graderName: grader });
        const cells = await withDatabase(world.root, (pool) => readCards(pool, session));
        let judged = 0;
        for (const cell of cells) {
          const value = judge({ requestId: world.requestId, grader, share: 0.5 }, cell, {
            id: cell.criterionId,
            control: cell.control,
          });
          if (value?.kind !== 'graded') continue;
          judged++;
          if (!cell.version)
            await work.judge(session, { card: cell.card, criterion: cell.criterion, expectedVersion: 0, value });
        }
        Object.assign(world.memory, { run: run.id, session, judged: String(judged) });
        // A visitor without this grader's cookie.
        const visitor = new DashboardClient(world.client.environment);
        await visitor.signIn();
        const visible = (await visitor.get(`/api/configured-runs/${run.id}/gradings`, GradingOverview)).some(
          (item) => item.id === session,
        );
        return {
          touched: [session],
          inputs: { run: `#${run.number}`, grader, judgments: judged, of: cells.length },
          expect: (after) => {
            const draft = after.gradings.find((item) => item.id === session);
            return [
              check(
                `The draft holds ${judged} of ${cells.length} judgments`,
                draft?.submittedAt === null && draft.graded === judged && draft.total === cells.length,
                draft ? `${draft.graded} of ${draft.total}` : 'missing',
              ),
              check('Other people do not see the draft', !visible, visible ? 'visible' : 'hidden'),
              check(
                'Results do not count it yet',
                after.results.length === world.before.results.length,
                `${after.results.length - world.before.results.length} new grades`,
              ),
            ];
          },
        };
      },
    },
    {
      title: 'The grader submits it unfinished',
      needs: () => [],
      async act(world) {
        const session = world.memory.session!;
        const run = runOf(world.before, world.memory.run);
        const judged = Number(world.memory.judged);
        await realWorkflows(world.client).submit(session);
        return {
          touched: [session, ...(run ? [run.id] : [])],
          inputs: { run: `#${run?.number}` },
          expect: (after) => {
            const grading = after.gradings.find((item) => item.id === session);
            const now = runOf(after, run?.id);
            const added = after.results.length - world.before.results.length;
            return [
              check(
                'The run shows one more grading',
                now?.gradings === (run?.gradings ?? 0) + 1 && grading?.submittedAt != null,
                `${now?.gradings} gradings`,
              ),
              check(
                `Results gain ${judged} grades and nothing for the ungraded ones`,
                added === judged,
                `${added} new grades`,
              ),
            ];
          },
        };
      },
    },
  ],
};

const credentialRevocation: Scenario = {
  name: 'credential-revocation',
  summary: 'Someone revokes the runner’s credential, then pairs it again as the same runtime.',
  prerequisites: 'A paired runner.',
  steps: [
    {
      title: 'The credential is revoked',
      needs: needPaired,
      async act(world) {
        const id = world.state.runtimeId!;
        const active = world.before.runs.filter((run) => run.runtimeId === id && run.state === 'running');
        const revoked = await world.client.attempt('POST', `/api/runtimes/${id}/revoke`, {});
        if (revoked.status !== 200) throw new DevError(`Revoking failed with HTTP ${revoked.status}.`);
        const accepted = await runnerCredentials(world.root);
        return {
          touched: [id, ...active.map((run) => run.id)],
          inputs: { runtimeId: id },
          expect: (after) => [
            check(
              'Runtimes shows no valid credential',
              after.runtimes.find((runtime) => runtime.id === id)?.connected === false,
              `${after.runtimes.filter((runtime) => !runtime.connected).length} without one`,
            ),
            check('The dashboard rejects the old credential', accepted === false, accepted ? 'accepted' : 'rejected'),
            ...active.flatMap((run) => [
              check(
                `Run #${run.number}, which was in progress, ends`,
                runOf(after, run.id)?.state === 'failed',
                describe(runOf(after, run.id)),
              ),
              kept(run, runOf(after, run.id)),
            ]),
          ],
        };
      },
    },
    {
      title: 'The runner pairs again',
      needs: (world) => (world.control.link === 'up' ? [] : [RECONNECT]),
      async act(world) {
        const id = world.state.runtimeId!;
        if (!runtimeOf(world)?.connected || !world.runnerProcess) {
          await stopService(world.root, 'runner');
          await startRunner(world.client, world.state, world.save);
        }
        const state = await presence(world);
        const queued = world.before.runs.filter((run) => run.state === 'queued').map((run) => run.id);
        return {
          touched: [id, ...queued],
          inputs: { runtimeId: id },
          expect: (after) => [
            check(
              'The same runtime is connected again',
              world.state.runtimeId === id &&
                after.runtimes.find((runtime) => runtime.id === id)?.connected === true &&
                state !== 'offline',
              state,
            ),
            check(
              'No second runtime appears',
              after.runtimes.length === world.before.runtimes.length,
              `${after.runtimes.length} in total`,
            ),
          ],
        };
      },
    },
  ],
};

async function failingRun(world: World, contentId: string, taskIds: string[], chosen: string[]) {
  const run = await world.client.post('/api/configured-runs', RunSchema, {
    requestId: world.requestId,
    contentId,
    runtimeId: world.state.runtimeId,
    selection: { kind: 'subset', categoryIds: [], taskIds },
    entrants: chosen.map((model, index) => entrant(stableId(world.requestId, index), model, 120_000)),
    source: 'live',
  });
  await until(
    async () => !unfinished((await summary(world, run.runId)) ?? { state: 'missing' }),
    120,
    'The run did not finish.',
  );
  return run;
}
const outcomes = (run: Run | undefined, model: string) => {
  const id = run?.entrants.find((item) => item.model === model)?.id;
  return (run?.attempts ?? []).flatMap((attempt) =>
    attempt.entrantId === id && attempt.state.kind === 'terminal' ? [attempt.state.outcome] : [],
  );
};
const executionFailure: Scenario = {
  name: 'execution-failure',
  summary: 'One provider returns errors, a run partly fails, and a repeat succeeds after the provider recovers.',
  prerequisites: 'A paired, running, idle runner and a suite that is ready to run.',
  steps: [
    {
      title: 'A provider starts returning errors',
      needs: (world) => (selectWork(world) ? [] : [NO_SUITE]),
      async act(world) {
        const harness = world.pick<HarnessName>(['codex', 'claude'], 'harness');
        world.memory.harness = harness;
        setControl(world, { failing: [harness] });
        return {
          touched: [],
          inputs: { harness },
          expect: () => [
            check(
              `Calls through ${harness} fail from now on`,
              readControl(devPaths(world.root).control).failing.includes(harness),
              'simulated provider returns 503',
            ),
          ],
        };
      },
    },
    {
      title: 'A run partly fails',
      needs: (world) => [...needWorkingRunner(world), ...needIdle(world), ...(selectWork(world) ? [] : [NO_SUITE])],
      async act(world) {
        const { suite, content, tasks: all } = selectWork(world)!;
        const tasks = all.slice(0, 2);
        const failing = world.memory.harness as HarnessName;
        const [bad, good] = models(world, tasks, [failing, failing === 'codex' ? 'claude' : 'codex']) as [
          string,
          string,
        ];
        setControl(world, { failing: [failing] });
        const run = await failingRun(
          world,
          content.contentId,
          tasks.map((task) => task.id),
          [bad, good],
        );
        const view: ConfiguredRunView = await world.client.get(`/api/configured-runs/${run.runId}`, RunSchema);
        Object.assign(world.memory, {
          run: run.runId,
          contentId: content.contentId,
          tasks: JSON.stringify(tasks.map((task) => task.id)),
          models: JSON.stringify([bad, good]),
        });
        const log = view.attempts
          .flatMap((attempt) =>
            attempt.state.kind === 'terminal' && attempt.state.outcome.kind === 'failed'
              ? attempt.state.outcome.artifacts
              : [],
          )
          .find((item) => item.name === 'diagnostics/stderr.log');
        const text = log
          ? (await world.client.attempt('GET', `/api/configured-runs/${run.runId}/artifacts/${log.id}`)).body
          : '';
        return {
          touched: [run.runId],
          inputs: {
            suite: suite.title,
            contentId: content.contentId,
            tasks: tasks.map((task) => task.title),
            models: [bad, good],
          },
          expect: (after) => {
            const now = runOf(after, run.runId);
            const [failed, completed] = [outcomes(now, bad), outcomes(now, good)];
            return [
              check(
                `Every ${bad} attempt failed`,
                failed.length === tasks.length && failed.every((item) => item.kind === 'failed'),
                failed.map((item) => item.kind).join(', '),
              ),
              check(
                `Every ${good} attempt completed`,
                completed.length === tasks.length && completed.every((item) => item.kind === 'completed'),
                completed.map((item) => item.kind).join(', '),
              ),
              check(
                'The saved diagnostics name the provider error',
                text.includes('503'),
                text.trim() || 'no diagnostics',
              ),
              check('The run can still be graded', now?.canGrade === true, describe(now)),
            ];
          },
        };
      },
    },
    {
      title: 'The provider recovers and the run is repeated',
      needs: (world) => [...needWorkingRunner(world), ...needIdle(world)],
      async act(world) {
        setControl(world, { failing: [] });
        const chosen = JSON.parse(world.memory.models!) as string[];
        const taskIds = JSON.parse(world.memory.tasks!) as string[];
        const run = await failingRun(world, world.memory.contentId!, taskIds, chosen);
        return {
          touched: [run.runId],
          inputs: { contentId: world.memory.contentId, models: chosen },
          expect: (after) => {
            const all = chosen.flatMap((model) => outcomes(runOf(after, run.runId), model));
            const same =
              JSON.stringify(runOf(after, world.memory.run)) === JSON.stringify(runOf(world.before, world.memory.run));
            return [
              check(
                'Every attempt of the new run completed',
                all.length === taskIds.length * chosen.length && all.every((item) => item.kind === 'completed'),
                all.map((item) => item.kind).join(', '),
              ),
              check('The earlier run keeps its failures', same, same ? 'unchanged' : 'changed'),
            ];
          },
        };
      },
    },
  ],
};

const editable = (world: World) => {
  const candidates = usable(world);
  return candidates.length ? world.pick(candidates, 'suite') : undefined;
};
async function edit(world: World, suiteId: string, change: 'minor' | 'revision') {
  const { content } = await world.client.get(`/api/suites/${suiteId}`, SuiteView);
  // An interrupted step may already have saved its edit.
  const earlier = world.before.suites.find((suite) => suite.id === suiteId);
  const previous = earlier?.history.find((item) => item.contentId === earlier.current);
  if (previous && previous.contentId !== content.contentId) return { previous, saved: content };
  const definition = structuredClone(content.definition);
  const category = definition.categories.find((item) => item.tasks.length)!;
  const [task] = category.tasks;
  if (change === 'minor') task!.prompt = `${task!.prompt} Keep it under ${120 + content.ordinal * 10} words.`;
  else {
    const added = {
      ...task!,
      id: TaskId.parse(stableId(world.requestId, 0)),
      title: `Follow-up ${content.revision + 1}`,
      kind: 'text-generation' as const,
      prompt: 'Summarise the category in one sentence.',
    };
    delete added.path;
    category.tasks.push(added);
  }
  const saved = await world.client.post(`/api/suites/${suiteId}`, SuiteView, {
    expectedContentId: content.contentId,
    change,
    definition,
  });
  return { previous: content, saved: saved.content };
}
const suiteEdit: Scenario = {
  name: 'suite-edit',
  summary: 'Someone corrects a suite with a minor edit, then publishes a new revision.',
  prerequisites: 'A suite that is ready to run.',
  steps: [
    {
      title: 'A minor edit is saved',
      needs: (world) => (editable(world) ? [] : [NO_SUITE]),
      async act(world) {
        const { suite } = editable(world)!;
        world.memory.suite = suite.id;
        const { previous, saved } = await edit(world, suite.id, 'minor');
        return {
          touched: [suite.id],
          inputs: { suite: suite.title, from: previous.contentId },
          expect: (after) => {
            const now = after.suites.find((item) => item.id === suite.id);
            return [
              check(
                `The suite stays at revision ${previous.revision} with new content`,
                now?.current === saved.contentId && saved.revision === previous.revision,
                `revision ${saved.revision}`,
              ),
              check(
                'No run is added or changed',
                after.runs.length === world.before.runs.length,
                `${after.runs.length} runs`,
              ),
            ];
          },
        };
      },
    },
    {
      title: 'A new revision is published',
      needs: (world) => (world.before.suites.some((suite) => suite.id === world.memory.suite) ? [] : [NO_SUITE]),
      async act(world) {
        const id = world.memory.suite!;
        const { previous, saved } = await edit(world, id, 'revision');
        return {
          touched: [id],
          inputs: { suite: previous.definition.title, from: previous.contentId },
          expect: (after) => {
            const now = after.suites.find((item) => item.id === id);
            const old = now?.history.find((item) => item.revision === previous.revision);
            return [
              check(
                `Revision ${previous.revision + 1} is current`,
                now?.current === saved.contentId && saved.revision === previous.revision + 1,
                `revision ${saved.revision}`,
              ),
              check(
                `Revision ${previous.revision} is unchanged`,
                JSON.stringify(old) === JSON.stringify(previous),
                old ? 'unchanged' : 'missing',
              ),
            ];
          },
        };
      },
    },
  ],
};

export const scenarios: Scenario[] = [
  runnerOutage,
  arrivingResults,
  partialGrading,
  credentialRevocation,
  executionFailure,
  suiteEdit,
];

/** A UUID derived from another, so that repeating an interrupted step sends identical requests. */
export function stableId(base: string, index: number) {
  const digits = Math.floor(chance(base, index) * 0xffffffff)
    .toString(16)
    .padStart(8, '0');
  return `${digits}${base.slice(8)}`;
}
