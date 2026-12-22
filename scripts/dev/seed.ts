/**
 * Brings the reference dataset into an environment. Both ways of doing it share this file's order
 * of events and dates. They differ in who does the work: see `Workflows`.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type pg from 'pg';
import { z } from 'zod';
import { contentDigest } from '../../packages/contracts/src/canonical.ts';
import {
  BlindGradingSession,
  GradingLifecycle,
  Judgment,
  type SaveJudgment,
} from '../../packages/contracts/src/blind-grading.ts';
import { ConfiguredRunView, type CreateConfiguredRun } from '../../packages/contracts/src/configured-runs.ts';
import { DashboardRuns } from '../../packages/contracts/src/dashboard.ts';
import { Definition, RatingControl, SuiteView } from '../../packages/contracts/src/suites.ts';
import type { DashboardClient } from './client.ts';
import { atomically, redate, withDatabase } from './database.ts';
import {
  DATASET_VERSION,
  judge,
  RANDOM_SEED,
  runs,
  suites,
  type GradingStory,
  type Moment,
  type RunStory,
  type SuiteStory,
} from './dataset.ts';
import { directWorkflows, prepareResults } from './direct.ts';
import { DevError, type State } from './environment.ts';
import { chance, simulatedModels } from './simulator.ts';

/** What a person or runner does to the application. */
export type Workflows = {
  createSuite(definition: Definition): Promise<SuiteView>;
  saveSuite(
    suiteId: string,
    change: { expectedContentId: string; change: 'minor' | 'revision'; definition: Definition },
  ): Promise<SuiteView>;
  createRun(input: z.input<typeof CreateConfiguredRun>): Promise<string>;
  cancelRun(runId: string): Promise<void>;
  /** Returns once the run has no unfinished attempts, or was stopped. */
  finishRun(runId: string): Promise<void>;
  startGrading(input: { reviewId: string; requestId: string; graderName: string }): Promise<string>;
  judge(sessionId: string, command: z.input<typeof SaveJudgment>): Promise<void>;
  submit(sessionId: string): Promise<void>;
};

/** The application's own HTTP API, with the environment's runner executing what it is assigned. */
export function realWorkflows(client: DashboardClient): Workflows {
  const run = async (id: string) =>
    (await client.get('/api/dashboard/runs', DashboardRuns)).find((item) => item.id === id);
  return {
    createSuite: (definition) => client.post('/api/suites', SuiteView, { definition }),
    saveSuite: (suiteId, change) => client.post(`/api/suites/${suiteId}`, SuiteView, change),
    createRun: async (input) => (await client.post('/api/configured-runs', ConfiguredRunView, input)).runId,
    cancelRun: async (id) => void (await client.post(`/api/configured-runs/${id}/cancel`, z.unknown(), {})),
    async finishRun(id) {
      let progress = '';
      let deadline = 0;
      for (;;) {
        const current = await run(id);
        if (!current || !['queued', 'running'].includes(current.state)) return;
        const seen = `${current.state} ${current.tasks.ran}`;
        if (seen !== progress) [progress, deadline] = [seen, Date.now() + 180_000];
        if (Date.now() > deadline)
          throw new DevError(
            `Run #${current.number} made no progress for three minutes. Check scripts/dev.sh logs runner, then retry.`,
          );
        await setTimeout(250);
      }
    },
    startGrading: async (input) => (await client.post('/api/blind-grading', BlindGradingSession, input)).id,
    judge: async (id, command) => void (await client.post(`/api/blind-grading/${id}/judgments`, Judgment, command)),
    submit: async (id) => void (await client.post(`/api/blind-grading/${id}/submit`, GradingLifecycle, {})),
  };
}

export type Preparation = 'direct' | 'workflow';
type Context = { pool: pg.Pool; work: Workflows; date: (moment: Moment, seconds?: number) => Date; runtimeId: string };

/** Adds whichever sample records are missing. Existing records are never changed. */
export async function seed(
  client: DashboardClient,
  state: State,
  save: (state: State) => Promise<void>,
  how: Preparation,
  report: (text: string) => void = () => {},
) {
  const { root } = client.environment;
  // Saved first, so an interrupted load continues with the same dates and grader.
  state.dataset ??= {
    version: DATASET_VERSION,
    randomSeed: RANDOM_SEED,
    preparation: how,
    anchor: new Date().toISOString().slice(0, 10),
  };
  state.reviewer ??= randomBytes(32).toString('hex');
  await save(state);
  const { runtimeId, reviewer, dataset } = state;
  if (!runtimeId) throw new DevError('The environment has no paired runner. Run scripts/dev.sh up.');
  if (dataset.version !== DATASET_VERSION)
    throw new DevError(
      `This environment holds version ${dataset.version} of the sample data, and this checkout has version ${DATASET_VERSION}. Use scripts/dev.sh reset to replace it.`,
    );
  const anchor = Date.parse(`${dataset.anchor}T00:00:00Z`);
  const date = ({ day, time }: Moment, seconds = 0) => {
    const [hours = 0, minutes = 0, rest = 0] = time.split(':').map(Number);
    return new Date(anchor + ((day * 24 + hours) * 60 + minutes) * 60_000 + (rest + seconds) * 1000);
  };
  await withDatabase(root, async (pool) => {
    if (how === 'workflow') {
      client.setCookie('vibe_grading_authority', reviewer);
      return load({ pool, work: realWorkflows(client), date, runtimeId }, report);
    }
    // Results are computed before the transaction, which keeps the runner waiting for its next claim.
    const results = await prepareResults(root);
    return atomically(pool, (inner) =>
      load({ pool: inner, work: directWorkflows(inner, runtimeId, reviewer, results), date, runtimeId }, () => {}),
    );
  });
}

async function load(context: Context, report: (text: string) => void) {
  const contents = new Map<string, (string | undefined)[]>();
  for (const suite of suites) contents.set(suite.name, await loadSuite(context, suite));
  for (const [index, story] of runs.entries()) {
    // A run that was cancelled in the queue needs the one before it to occupy the runner.
    const next = runs[index + 1];
    await loadRun(context, story, contents, next?.cancelled ? next : undefined);
    if (!story.cancelled) report(`Run ${index + 1} of ${runs.length} is in place.`);
  }
}

async function loadSuite({ pool, work, date }: Context, story: SuiteStory) {
  const first = story.versions[0]!.definition.categories[0]!.id;
  // Contents are never deleted, so the original one identifies the suite whatever it became.
  const known = await pool.query(
    'SELECT suite_id FROM suite_contents WHERE ordinal=1 AND definition @> $1::jsonb ORDER BY created_at LIMIT 1',
    [JSON.stringify({ categories: [{ id: first }] })],
  );
  const suiteId: string | undefined = known.rows[0]?.suite_id;
  const stored = suiteId
    ? z
        .array(z.object({ id: z.string(), digest: z.string() }))
        .parse(
          (await pool.query('SELECT id, digest FROM suite_contents WHERE suite_id=$1 ORDER BY ordinal', [suiteId]))
            .rows,
        )
    : [];
  const ids: (string | undefined)[] = [];
  let head: SuiteView | undefined;
  let current = stored.at(-1)?.id;
  for (const version of story.versions) {
    const definition = Definition.parse(version.definition);
    const existing = stored.find((content) => content.digest === contentDigest({ schemaVersion: 1, definition }));
    if (existing) {
      ids.push(existing.id);
      continue;
    }
    // Someone edited the suite before its history was complete. Their version stays the latest.
    if (stored.length && !head && current !== ids.at(-1)) {
      ids.push(undefined);
      continue;
    }
    head = current
      ? await work.saveSuite(suiteId ?? head!.content.suiteId, {
          expectedContentId: current,
          change: version.change,
          definition,
        })
      : await work.createSuite(definition);
    current = head.content.contentId;
    // Runs copy this date, so it has to be right before the first one.
    await redate(pool, [['UPDATE suite_contents SET created_at=$2 WHERE id=$1', [current, date(version.at)]]]);
    ids.push(current);
  }
  return ids;
}

const find = async (pool: pg.Pool, story: RunStory) =>
  (await pool.query('SELECT id, review_id FROM configured_runs WHERE request_id=$1', [story.requestId])).rows[0] as
    | { id: string; review_id: string }
    | undefined;

async function createRun(
  { pool, work, date, runtimeId }: Context,
  story: RunStory,
  contents: Map<string, (string | undefined)[]>,
) {
  const contentId = contents.get(story.suite)?.[story.version];
  if (!contentId || (await find(pool, story))) return;
  const id = await work.createRun({
    requestId: story.requestId,
    contentId,
    runtimeId,
    selection: story.taskIds ? { kind: 'subset', categoryIds: [], taskIds: story.taskIds } : { kind: 'all' },
    entrants: story.entrants,
    source: 'live',
  });
  // The runner takes the oldest run first, so this also puts it ahead of newer work.
  await redate(pool, [['UPDATE configured_runs SET created_at=$2 WHERE id=$1', [id, date(story.at)]]]);
}

async function loadRun(
  context: Context,
  story: RunStory,
  contents: Map<string, (string | undefined)[]>,
  queuedBehind: RunStory | undefined,
) {
  const { pool, work, date } = context;
  await createRun(context, story, contents);
  if (queuedBehind && !(await find(pool, queuedBehind))) {
    await createRun(context, queuedBehind, contents);
    const queued = await find(pool, queuedBehind);
    if (queued) {
      await work.cancelRun(queued.id);
      const cancelled = date(queuedBehind.at, 95);
      await redate(pool, [
        ['UPDATE run_cancellations SET cancelled_at=$2 WHERE run_id=$1', [queued.id, cancelled]],
        ['UPDATE run_abandonments SET abandoned_at=$2 WHERE run_id=$1', [queued.id, cancelled]],
      ]);
    }
  }
  const run = await find(pool, story);
  if (!run || story.cancelled) return;
  await work.finishRun(run.id);
  await redateAttempts(context, story, run.id);
  const ready = await pool.query(
    `SELECT 1 FROM configured_attempts a JOIN attempt_outcomes o ON o.attempt_id=a.id WHERE a.run_id=$1 AND o.outcome->>'kind'='completed' LIMIT 1`,
    [run.id],
  );
  if (ready.rowCount) for (const grading of story.gradings) await loadGrading(context, grading, run.review_id);
}

/** Attempts ran now, in seconds. The history shows how long such models would have taken. */
async function redateAttempts({ pool, date }: Context, story: RunStory, runId: string) {
  const attempts = z
    .array(
      z.object({
        id: z.string(),
        task_id: z.string(),
        entrant_id: z.string(),
        started: z.boolean(),
        received_at: z.date(),
      }),
    )
    .parse(
      (
        await pool.query(
          `SELECT a.id,a.task_id,a.entrant_id,s.attempt_id IS NOT NULL AS started,o.received_at FROM configured_attempts a JOIN attempt_outcomes o ON o.attempt_id=a.id
          LEFT JOIN attempt_starts s ON s.attempt_id=a.id WHERE a.run_id=$1 ORDER BY a.ordinal`,
          [runId],
        )
      ).rows,
    );
  let elapsed = 20;
  const statements: Parameters<typeof redate>[1] = [];
  // Dates in the past were set by an earlier load.
  if (!attempts.some((attempt) => attempt.received_at.getTime() - date(story.at).getTime() > 12 * 3_600_000)) return;
  for (const attempt of attempts) {
    const model = story.entrants.find((entrant) => entrant.id === attempt.entrant_id)?.model;
    const typical = simulatedModels.find((item) => item.id === model)?.seconds ?? 20;
    const seconds = attempt.started
      ? Math.round(typical * (0.6 + chance(RANDOM_SEED, story.requestId, attempt.task_id, attempt.entrant_id) * 0.9))
      : 1;
    statements.push([
      'UPDATE attempt_starts SET started_at=$2 WHERE attempt_id=$1',
      [attempt.id, date(story.at, elapsed)],
    ]);
    elapsed += seconds;
    statements.push([
      'UPDATE attempt_outcomes SET received_at=$2 WHERE attempt_id=$1',
      [attempt.id, date(story.at, elapsed)],
    ]);
    elapsed += 2;
  }
  await redate(pool, statements);
}

/** The server's private mapping tells which entrant is behind each anonymous card. */
export async function readCards(pool: pg.Pool, sessionId: string) {
  const Row = z.object({
    card: z.string(),
    criterion: z.string(),
    criterionId: z.string(),
    control: RatingControl,
    taskId: z.string(),
    version: z.number(),
    model: z.string(),
    effort: z.string(),
  });
  const rows = await pool.query(
    `SELECT card->>'handle' AS card, criterion->>'handle' AS criterion, criterion->'snapshot'->>'id' AS "criterionId", criterion->'snapshot'->>'control' AS control,
      task->>'taskId' AS "taskId", j.version, entrant->>'model' AS model,
      coalesce(entrant->'settings'->>'reasoningEffort',entrant->'settings'->>'effort',entrant->'settings'->>'variant','auto') AS effort
    FROM blind_grading_sessions s JOIN configured_runs r ON r.id=s.run_id
    CROSS JOIN LATERAL jsonb_array_elements(s.mapping->'categories') category
    CROSS JOIN LATERAL jsonb_array_elements(category->'tasks') task
    CROSS JOIN LATERAL jsonb_array_elements(task->'cards') card
    CROSS JOIN LATERAL jsonb_array_elements(task->'criteria') criterion
    JOIN blind_grading_judgments j ON j.session_id=s.id AND j.card_handle=(card->>'handle')::uuid AND j.criterion_handle=(criterion->>'handle')::uuid
    JOIN configured_attempts a ON a.id=(card->>'attemptId')::uuid
    JOIN LATERAL jsonb_array_elements(r.snapshot->'entrants') entrant ON entrant->>'id'=a.entrant_id::text
    WHERE s.id=$1 ORDER BY a.ordinal, criterion->'snapshot'->>'id'`,
    [sessionId],
  );
  return z.array(Row).parse(rows.rows);
}

async function loadGrading({ pool, work, date }: Context, story: GradingStory, reviewId: string) {
  const existing = await pool.query(
    'SELECT d.session_id, s.session_id IS NOT NULL AS submitted, d.created_at=$2 AS dated FROM grading_details d LEFT JOIN grading_submissions s USING(session_id) WHERE d.request_id=$1',
    [story.requestId, date(story.at)],
  );
  if (existing.rows[0]?.dated) return;
  const session = await work.startGrading({ reviewId, requestId: story.requestId, graderName: story.grader });
  if (!existing.rows[0]?.submitted) {
    for (const cell of await readCards(pool, session)) {
      const value = cell.version ? undefined : judge(story, cell, { id: cell.criterionId, control: cell.control });
      if (value) await work.judge(session, { card: cell.card, criterion: cell.criterion, expectedVersion: 0, value });
    }
    if (story.submitted) await work.submit(session);
  }
  await redate(pool, [
    ['UPDATE grading_submissions SET submitted_at=$2 WHERE session_id=$1', [session, date(story.at, 25 * 60)]],
    ['UPDATE grading_details SET created_at=$2 WHERE session_id=$1', [session, date(story.at)]],
  ]);
}
