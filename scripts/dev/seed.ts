import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { BlindGradingSession, BlindGradingTask, GradingLifecycle, Judgment } from '../../packages/contracts/src/blind-grading.ts';
import { ConfiguredRunView } from '../../packages/contracts/src/configured-runs.ts';
import { DashboardRuns } from '../../packages/contracts/src/dashboard.ts';
import { SuiteHistory, SuiteList, SuiteView } from '../../packages/contracts/src/suites.ts';
import type { DashboardClient } from './client.ts';
import { DevError, type State } from './environment.ts';

// Fixed IDs identify the sample records, so repeating the seed finds them again.
const id = (group: number, index: number) => `5eed0000-0000-4000-8000-00000000${group}${String(index).padStart(3, '0')}`;
const clarity = id(1, 1);
const quality = id(1, 2);
const task = (index: number, title: string, kind: string, prompt: string) => ({
  id: id(3, index),
  title,
  kind,
  prompt,
  criterionIds: [clarity, quality],
});
const definition = {
  title: 'Everyday tasks (sample)',
  description: 'A small fictional suite for trying out runs, grading, and results.',
  categories: [
    {
      id: id(2, 1),
      title: 'Writing',
      tasks: [
        task(1, 'Library opening hours', 'text-generation', 'Write a friendly notice that the Fernhill library now opens at 9 on Saturdays.'),
        task(2, 'Explain a tide table', 'text-generation', 'Explain to a ten-year-old how to read a tide table.'),
      ],
    },
    {
      id: id(2, 2),
      title: 'Visual work',
      tasks: [
        task(3, 'Tea shop page', 'html-interactive', 'Build a one-page site for a small tea shop with one interactive element.'),
        task(4, 'Calm background', 'image-generation', 'Create a calm abstract background image.'),
      ],
    },
  ],
  evaluation: {
    conversion: 'rating-control-v1',
    criteria: [
      { id: clarity, title: 'Clarity', instructions: 'Is the result easy to understand?', control: 'stars-5' },
      { id: quality, title: 'Overall quality', instructions: 'Would you use this result as it is?', control: 'slider-100' },
    ],
    rankingRules: [],
  },
  materials: { kind: 'none' },
};
const settings = { timeoutMs: 120_000 };
const entrants = [
  { id: id(4, 1), harness: 'codex', model: 'sim-atlas-large', settings: { ...settings, reasoningEffort: 'medium' } },
  { id: id(4, 2), harness: 'claude', model: 'sim-meridian', settings: { ...settings, effort: 'medium' } },
  { id: id(4, 3), harness: 'opencode', model: 'opencode-go/sim-juniper', settings },
];

/** Adds whichever sample records are missing. Existing records are never changed. */
export async function seed(client: DashboardClient, state: State, save: (state: State) => Promise<void>) {
  const suiteId = await findSuite(client, state);
  let suite: SuiteView;
  if (suiteId) suite = await client.get(`/api/suites/${suiteId}`, SuiteView);
  else {
    suite = await client.post('/api/suites', SuiteView, { definition });
    state.suiteId = suite.content.suiteId;
    await save(state);
  }
  const findRun = async () =>
    (await client.get('/api/dashboard/runs', DashboardRuns))
      .filter((run) => run.suiteId === suite.content.suiteId && run.entrants.some((entrant) => entrant.id === entrants[0]?.id))
      .at(-1);
  if (!(await findRun()))
    await client.post('/api/configured-runs', ConfiguredRunView, {
      requestId: id(5, 1),
      contentId: suite.content.contentId,
      runtimeId: state.runtimeId,
      selection: { kind: 'all' },
      entrants,
      source: 'live',
    });
  const deadline = Date.now() + 180_000;
  let run = await findRun();
  while (run && ['queued', 'running'].includes(run.state)) {
    if (Date.now() > deadline) throw new DevError('The sample run is still waiting. Check scripts/dev.sh logs runner, then run seed again.');
    await setTimeout(250);
    run = await findRun();
  }
  // A run the user cancelled stays as it is.
  if (!run?.canGrade || run.gradings > 0) return;
  if (!state.grading) {
    state.grading = { requestId: randomUUID(), authority: randomBytes(32).toString('hex') };
    await save(state);
  }
  // After an interruption, the same request returns the same session and the same judgments replay.
  client.setCookie('vibe_grading_authority', state.grading.authority);
  const session = await client.post('/api/blind-grading', BlindGradingSession, {
    reviewId: run.reviewId,
    requestId: state.grading.requestId,
    graderName: 'Sample reviewer',
  });
  let position = 0;
  for (const entry of session.categories.flatMap((category) => category.tasks)) {
    const detail = await client.get(`/api/blind-grading/${session.id}/tasks/${entry.handle}`, BlindGradingTask);
    for (const card of detail.cards)
      if (card.kind === 'completed')
        for (const criterion of detail.criteria) {
          const score = [4, 3, 5, 2, 4, 5, 3][position++ % 7] ?? 3;
          await client.post(`/api/blind-grading/${session.id}/judgments`, Judgment, {
            card: card.handle,
            criterion: criterion.handle,
            expectedVersion: 0,
            value: {
              kind: 'graded',
              selection: criterion.control === 'stars-5' ? { control: 'stars-5', value: score } : { control: 'slider-100', value: score * 18 },
            },
          });
        }
  }
  await client.post(`/api/blind-grading/${session.id}/submit`, GradingLifecycle, {});
}

async function findSuite(client: DashboardClient, state: State) {
  const suites = await client.get('/api/suites', SuiteList);
  if (state.suiteId && suites.some((suite) => suite.suiteId === state.suiteId)) return state.suiteId;
  for (const suite of suites) {
    const history = await client.get(`/api/suites/${suite.suiteId}/history`, SuiteHistory);
    if (history.some((content) => content.definition.categories.some((category) => definition.categories.some((own) => own.id === category.id))))
      return suite.suiteId;
  }
  return undefined;
}
