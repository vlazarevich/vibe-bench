/** Reads everything a dashboard user can see, for comparing environments and moments. */
import {
  BlindGradingTask,
  BlindGradingSession,
  GradingOverview,
  RevealedEntrants,
} from '../../packages/contracts/src/blind-grading.ts';
import { ConfiguredRunView } from '../../packages/contracts/src/configured-runs.ts';
import { DashboardRuns, DashboardRuntimes } from '../../packages/contracts/src/dashboard.ts';
import { ResultsData } from '../../packages/contracts/src/results.ts';
import { SuiteHistory, SuiteList, SuiteView } from '../../packages/contracts/src/suites.ts';
import type { DashboardClient } from './client.ts';

export type Observation = Awaited<ReturnType<typeof observe>>;
const text = (value: unknown) => JSON.stringify(value);
const sorted = <T>(items: T[]) => items.sort((a, b) => (text(a) < text(b) ? -1 : 1));

/** Drafts are visible only to their grader, so the client's grading cookie decides which appear. */
export async function observe(client: DashboardClient) {
  const suites = [];
  // Oldest first, so that later records do not move earlier ones.
  for (const { lastRun, lastRunNumber, suiteId } of (await client.get('/api/suites', SuiteList)).reverse()) {
    const [{ content, assessment }, history] = [
      await client.get(`/api/suites/${suiteId}`, SuiteView),
      await client.get(`/api/suites/${suiteId}/history`, SuiteHistory),
    ];
    suites.push({
      id: suiteId,
      title: content.definition.title,
      lastRun,
      lastRunNumber,
      current: content.contentId,
      ready: assessment.kind,
      history: history.reverse(),
    });
  }
  suites.sort((a, b) => ((a.history[0]?.createdAt ?? '') < (b.history[0]?.createdAt ?? '') ? -1 : 1));
  const runs = [];
  const gradings = [];
  for (const summary of (await client.get('/api/dashboard/runs', DashboardRuns)).reverse()) {
    const run = await client.get(`/api/configured-runs/${summary.id}`, ConfiguredRunView);
    const { runtimeName: _, reviewId: __, ...shown } = summary;
    runs.push({
      ...shown,
      title: summary.title,
      contentId: run.snapshot.content.contentId,
      taskIds: run.snapshot.selectedTaskIds,
      preparation: run.preparation,
      attempts: run.attempts,
    });
    for (const entry of (await client.get(`/api/configured-runs/${summary.id}/gradings`, GradingOverview)).reverse()) {
      const judgments = entry.own ? await readJudgments(client, entry.id, entry.submittedAt !== null) : null;
      gradings.push({ runId: summary.id, ...entry, judgments });
    }
  }
  const { observations } = await client.get('/api/results?from=2000-01-01&to=2100-01-01&source=live', ResultsData);
  const runtimes = (await client.get('/api/dashboard/runtimes', DashboardRuntimes)).map(
    ({ id, connected, registration }) => ({ id, connected, harnesses: registration?.harnesses }),
  );
  // Leading with the run number keeps the order independent of random IDs.
  const numbers = new Map<string, number>(runs.map((run) => [run.id, run.number]));
  const results = sorted(observations.map(({ runId, ...grade }) => ({ run: numbers.get(runId), ...grade })));
  return { suites, runs, gradings, results, runtimes };
}

/** Cards are shuffled per session. Once entrants are revealed, judgments can be listed by entrant. */
async function readJudgments(client: DashboardClient, id: string, submitted: boolean) {
  const session = await client.get(`/api/blind-grading/${id}`, BlindGradingSession);
  const revealed = submitted ? await client.get(`/api/blind-grading/${id}/reveal`, RevealedEntrants) : [];
  const judgments = [];
  for (const entry of session.categories.flatMap((category) => category.tasks)) {
    const task = await client.get(`/api/blind-grading/${id}/tasks/${entry.handle}`, BlindGradingTask);
    for (const card of task.cards)
      if (card.kind === 'completed') {
        const entrant = revealed.find((item) => item.card === card.handle);
        for (const judgment of card.judgments)
          judgments.push({
            task: task.title,
            entrant: entrant ? `${entrant.model} ${entrant.effort}` : 'hidden',
            criterion: task.criteria.find((criterion) => criterion.handle === judgment.criterion)?.title,
            value: judgment.value,
          });
      }
  }
  return sorted(judgments);
}

/**
 * Removes what differs between equivalent environments: random IDs become numbers in order of
 * appearance, and dates become offsets from the day the sample data was loaded. A browser
 * recording's bytes also vary, so only its files' names and kinds stay.
 */
export function normalize(observation: Observation, anchor = '1970-01-01') {
  const start = Date.parse(`${anchor}T00:00:00Z`);
  const names = new Map<string, string>();
  const day = (time: number) => `day ${Math.floor((time - start) / 86_400_000)}`;
  const varying = /^browser\//;
  return JSON.stringify(
    observation,
    (key, value: unknown) => {
      if (
        value &&
        typeof value === 'object' &&
        'sha256' in value &&
        'name' in value &&
        varying.test(String(value.name))
      )
        return { ...value, bytes: 0, sha256: 'varies' };
      // Covers the content's date and IDs, which are compared themselves.
      if (key === 'digest' && typeof value === 'string') return undefined;
      return value;
    },
    2,
  )
    .replace(
      /"(\d{4}-\d\d-\d\d)(?:T([\d:.]+)Z)?"/g,
      (_, date: string, time?: string) => `"${day(Date.parse(date))}${time ? ` ${time}` : ''}"`,
    )
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (uuid) => {
      if (uuid.startsWith('5eed')) return uuid;
      if (!names.has(uuid)) names.set(uuid, `id-${names.size + 1}`);
      return names.get(uuid)!;
    });
}
