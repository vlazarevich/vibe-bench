/**
 * The reference dataset: a fictional benchmark and twelve weeks of work on it. This file says what
 * exists and when it happened; seed.ts brings it into an environment. Change DATASET_VERSION with
 * any change that alters the resulting data.
 */
import type { z } from 'zod';
import type { Entrant } from '../../packages/contracts/src/configured-runs.ts';
import type { Definition, RatingControl, RatingSelection, TaskKind } from '../../packages/contracts/src/suites.ts';
import { chance, skillOf } from './simulator.ts';

export const DATASET_VERSION = 1;
export const RANDOM_SEED = 59;

// Fixed IDs identify the sample records, so repeating the seed finds them again.
const id = (group: number, index: number) =>
  `5eed0001-0000-4000-8000-00000000${group}${String(index).padStart(3, '0')}`;
type Input = z.input<typeof Definition>;
type Kind = z.infer<typeof TaskKind>;
type Control = z.infer<typeof RatingControl>;

const criterion = (index: number, title: string, instructions: string, control: Control) => ({
  id: id(1, index),
  title,
  instructions,
  control,
});
const category = (index: number, title: string, tasks: Input['categories'][number]['tasks']) => ({
  id: id(2, index),
  title,
  tasks,
});
const task = (index: number, title: string, kind: Kind, prompt: string, criteria: { id: string }[]) => ({
  id: id(3, index),
  title,
  kind,
  prompt,
  criterionIds: criteria.map((item) => item.id),
});
const evaluation = (criteria: ReturnType<typeof criterion>[]) => ({
  conversion: 'rating-control-v1' as const,
  criteria,
  rankingRules: [],
});

const clarity = criterion(1, 'Clarity', 'Is the result easy to understand on a first reading?', 'stars-5');
const usefulness = criterion(2, 'Usefulness', 'How much editing would it need before you could use it?', 'slider-100');
const tone = criterion(3, 'Tone', 'Does the tone suit the intended reader?', 'thumbs');
const opening = task(
  1,
  'Library opening hours',
  'text-generation',
  'Write a friendly notice that the Fernhill library now opens at 9 on Saturdays.',
  [clarity, usefulness],
);
const tide = task(2, 'Explain a tide table', 'text-generation', 'Explain to a ten-year-old how to read a tide table.', [
  clarity,
  usefulness,
]);
const apology = task(
  3,
  'Late delivery apology',
  'text-generation',
  'Apologise to a customer whose handmade lamp will arrive two weeks late.',
  [clarity, usefulness],
);
const recipe = task(
  4,
  'Shorten a recipe',
  'text-generation',
  'Rewrite a twelve-step soup recipe as five steps without losing anything important.',
  [clarity, usefulness],
);
const toned = [clarity, usefulness, tone];
const writing: Input = {
  title: 'Everyday writing',
  description: 'Short pieces people write at home and in small businesses.',
  categories: [category(1, 'Notices', [opening, apology]), category(2, 'Explanations', [tide, recipe])],
  evaluation: evaluation([clarity, usefulness]),
  materials: { kind: 'none' },
};
const writingClarified: Input = {
  ...writing,
  categories: [
    category(1, 'Notices', [
      opening,
      { ...apology, prompt: `${apology.prompt} Offer a refund, but do not promise a new date.` },
    ]),
    category(2, 'Explanations', [tide, recipe]),
  ],
};
const writingWithTone: Input = {
  ...writingClarified,
  description: 'Short pieces people write at home and in small businesses. Revision 2 also judges tone.',
  categories: [
    ...writingClarified.categories.map((item) => ({
      ...item,
      tasks: item.tasks.map((entry) => ({ ...entry, criterionIds: toned.map(({ id }) => id) })),
    })),
    category(3, 'Replies', [
      task(
        5,
        'Decline an invitation',
        'text-generation',
        'Decline a neighbour’s invitation to a street party and suggest meeting another day.',
        toned,
      ),
    ]),
  ],
  evaluation: evaluation(toned),
};

const look = criterion(
  11,
  'Visual quality',
  'Is it pleasant to look at, with consistent spacing and colour?',
  'slider-10',
);
const works = criterion(12, 'Works as asked', 'Does everything the prompt asks for work?', 'thumbs');
const teaShop = task(
  11,
  'Tea shop page',
  'html-static',
  'Build a one-page site for a small tea shop with opening hours and a short menu.',
  [look, works],
);
const counter = task(
  12,
  'Seat counter',
  'html-interactive',
  'Build a page that counts free seats in a workshop as people click a button.',
  [look, works],
);
const background = task(
  13,
  'Calm background',
  'image-generation',
  'Create a calm abstract background image in two colours.',
  [look],
);
const poster = task(15, 'Market poster', 'image-generation', 'Create a poster image for a weekend plant market.', [
  look,
]);
const storefronts: Input = {
  title: 'Small storefronts',
  description: 'Pages and images for small shops.',
  categories: [
    category(11, 'Pages', [teaShop, counter]),
    category(12, 'Images', [background]),
    // No repository declares a starting page, so every entrant skips this task. Revision 2 removes it.
    category(13, 'Checks', [
      task(
        14,
        'Walk through the order form',
        'browser-scenario',
        'Open the order form, add one item, and confirm the total.',
        [works],
      ),
    ]),
  ],
  evaluation: evaluation([look, works]),
  materials: { kind: 'none' },
};
const storefrontsWithPosters: Input = {
  ...storefronts,
  description: 'Pages and images for small shops. Revision 2 replaces the browser check with a poster.',
  categories: [category(11, 'Pages', [teaShop, counter]), category(12, 'Images', [background, poster])],
};

const correct = criterion(
  21,
  'Correctness',
  'Does the result do what the task asks without side effects?',
  'slider-100',
);
const care = criterion(22, 'Care', 'Does the result keep everything that should not change?', 'stars-5');
const fieldTasks = {
  minutes: task(
    21,
    'Tidy meeting notes',
    'text-editing',
    'Edit notes/meeting.txt into short minutes. Keep every decision and date.',
    [correct, care],
  ),
  harbour: task(
    22,
    'Warm up the harbour photo',
    'image-editing',
    'Make images/harbour.png warmer without changing the composition.',
    [correct, care],
  ),
  describe: task(
    23,
    'Describe the harbour photo',
    'image-understanding',
    'Describe images/harbour.png for someone who cannot see it.',
    [correct],
  ),
  slug: task(
    24,
    'Fix accented titles',
    'coding-bugfix',
    'Note titles with accents lose letters in their file names. Fix src/slug.js.',
    [correct, care],
  ),
  tags: task(
    25,
    'List note tags',
    'coding-feature',
    'Implement tags(note) in src/tags.js. It returns the distinct #tags in lower case.',
    [correct, care],
  ),
  add: task(
    26,
    'Add an entry',
    'browser-scenario',
    'Add one entry on the notes page and confirm that the counter shows it.',
    [correct],
  ),
};
const fieldNotes = (requestedRef: string, extra: Partial<Input> = {}): Input => ({
  title: 'Field notes upkeep',
  description: 'Maintenance work in a small notes repository.',
  categories: [
    category(21, 'Documents', [fieldTasks.minutes, fieldTasks.harbour, fieldTasks.describe]),
    category(22, 'Code', [fieldTasks.slug, fieldTasks.tags]),
    category(23, 'Browser', [fieldTasks.add]),
  ],
  evaluation: evaluation([correct, care]),
  // The runner's Git maps this address to a local copy. See repository.ts.
  materials: { kind: 'repository', url: SAMPLE_REPOSITORY, requestedRef },
  ...extra,
});
export const SAMPLE_REPOSITORY = 'https://samples.example/field-notes.git';
/** What the sample repository declares for each task. */
export const manifest = {
  version: 1 as const,
  tasks: {
    [fieldTasks.minutes.id]: { inputs: ['notes/meeting.txt'], outputs: [], browser: null },
    [fieldTasks.harbour.id]: {
      inputs: ['images/harbour.png'],
      outputs: [{ path: 'images/harbour-warm.png', kind: 'image' as const }],
      browser: null,
    },
    [fieldTasks.describe.id]: { inputs: ['images/harbour.png'], outputs: [], browser: null },
    [fieldTasks.slug.id]: {
      inputs: [],
      outputs: [{ path: 'src/slug.js', kind: 'code' as const }],
      checks: [
        { name: 'Plain titles', command: 'node', args: ['test/slug-plain.js'] },
        { name: 'Accented titles', command: 'node', args: ['test/slug-accents.js'] },
      ],
      browser: null,
    },
    [fieldTasks.tags.id]: {
      inputs: [],
      outputs: [{ path: 'src/tags.js', kind: 'code' as const }],
      checks: [
        { name: 'Finds tags', command: 'node', args: ['test/tags-find.js'] },
        { name: 'Lists each tag once', command: 'node', args: ['test/tags-distinct.js'] },
      ],
      browser: null,
    },
    [fieldTasks.add.id]: {
      inputs: [],
      outputs: [],
      browser: { kind: 'local' as const, entry: 'site/index.html', instructions: 'Use the Add button.' },
    },
  },
};

/** Days count back from the day the dataset was loaded; the time is UTC. */
export type Moment = { day: number; time: string };
const at = (day: number, time: string): Moment => ({ day, time });
export type SuiteStory = { name: string; versions: { change: 'minor' | 'revision'; at: Moment; definition: Input }[] };
export const suites: SuiteStory[] = [
  {
    name: 'writing',
    versions: [
      { change: 'revision', at: at(-84, '09:12:00'), definition: writing },
      { change: 'minor', at: at(-58, '14:40:00'), definition: writingClarified },
      { change: 'revision', at: at(-24, '10:05:00'), definition: writingWithTone },
    ],
  },
  {
    name: 'field-notes',
    versions: [
      // The first run fails because of this misspelled branch.
      { change: 'revision', at: at(-76, '11:20:00'), definition: fieldNotes('mian') },
      { change: 'minor', at: at(-75, '08:55:00'), definition: fieldNotes('main') },
      {
        change: 'revision',
        at: at(-33, '15:30:00'),
        definition: fieldNotes('main', {
          evaluation: evaluation([
            correct,
            { ...care, instructions: 'Does the result keep everything that should not change, including formatting?' },
          ]),
        }),
      },
    ],
  },
  {
    name: 'storefronts',
    versions: [
      { change: 'revision', at: at(-65, '13:00:00'), definition: storefronts },
      { change: 'revision', at: at(-40, '09:45:00'), definition: storefrontsWithPosters },
    ],
  },
  {
    // Not ready to run: one task still needs its prompt.
    name: 'translation',
    versions: [
      {
        change: 'revision',
        at: at(-3, '16:25:00'),
        definition: {
          title: 'Trail sign translations',
          description: 'Draft. Collect the original signs before the first run.',
          categories: [category(31, 'Signs', [task(31, 'Bridge closed', 'text-generation', '', [])])],
          evaluation: evaluation([criterion(31, 'Accuracy', 'Does the translation keep the meaning?', 'stars-5')]),
          materials: { kind: 'none' },
        },
      },
    ],
  },
];

type EntrantInput = z.input<typeof Entrant>;
const settings = { timeoutMs: 120_000 };
const entrants = {
  atlas: {
    id: id(4, 1),
    harness: 'codex',
    model: 'sim-atlas-large',
    settings: { ...settings, reasoningEffort: 'medium' },
  },
  atlasHigh: {
    id: id(4, 2),
    harness: 'codex',
    model: 'sim-atlas-large',
    settings: { ...settings, reasoningEffort: 'high' },
  },
  atlasSmall: {
    id: id(4, 3),
    harness: 'codex',
    model: 'sim-atlas-small',
    settings: { ...settings, reasoningEffort: 'low' },
  },
  meridian: { id: id(4, 4), harness: 'claude', model: 'sim-meridian', settings: { ...settings, effort: 'medium' } },
  meridianHigh: { id: id(4, 5), harness: 'claude', model: 'sim-meridian', settings: { ...settings, effort: 'high' } },
  meridianMini: { id: id(4, 6), harness: 'claude', model: 'sim-meridian-mini', settings },
  juniper: { id: id(4, 7), harness: 'opencode', model: 'opencode-go/sim-juniper', settings },
} satisfies Record<string, EntrantInput>;
const { atlas, atlasHigh, atlasSmall, meridian, meridianHigh, meridianMini, juniper } = entrants;

export type GradingStory = {
  requestId: string;
  grader: string;
  at: Moment;
  /** Share of judgments the grader made. The rest stay ungraded. */
  share: number;
  submitted: boolean;
};
let gradings = 0;
const grading = (grader: string, when: Moment, { share = 1, submitted = true } = {}): GradingStory => ({
  requestId: id(6, ++gradings),
  grader,
  at: when,
  share,
  submitted,
});
export type RunStory = {
  requestId: string;
  suite: string;
  /** Index into the suite's versions. */
  version: number;
  at: Moment;
  entrants: EntrantInput[];
  taskIds?: string[];
  /** Cancelled while it was still queued behind the run before it. */
  cancelled?: true;
  gradings: GradingStory[];
};
export const runs: RunStory[] = (
  [
    {
      suite: 'writing',
      version: 0,
      at: at(-82, '09:30:00'),
      entrants: [atlas, meridian, juniper],
      gradings: [grading('Imani', at(-82, '15:10:00')), grading('Tomasz', at(-81, '10:20:00'))],
    },
    { suite: 'field-notes', version: 0, at: at(-76, '11:32:00'), entrants: [atlas, meridian], gradings: [] },
    {
      suite: 'field-notes',
      version: 1,
      at: at(-75, '09:02:00'),
      entrants: [atlas, meridian, juniper],
      gradings: [grading('Imani', at(-74, '13:45:00'))],
    },
    {
      suite: 'storefronts',
      version: 0,
      at: at(-61, '14:15:00'),
      entrants: [atlas, meridian, juniper],
      gradings: [grading('Noor', at(-60, '09:05:00'))],
    },
    {
      suite: 'writing',
      version: 1,
      at: at(-52, '10:00:00'),
      entrants: [atlas, atlasSmall, meridian, meridianMini, juniper],
      gradings: [grading('Tomasz', at(-51, '16:30:00'))],
    },
    {
      suite: 'writing',
      version: 1,
      at: at(-52, '10:01:00'),
      entrants: [atlas, atlasSmall, meridian, meridianMini, juniper],
      cancelled: true,
      gradings: [],
    },
    {
      suite: 'storefronts',
      version: 1,
      at: at(-38, '12:20:00'),
      entrants: [atlas, meridian, meridianMini, juniper],
      gradings: [grading('Noor', at(-37, '11:00:00')), grading('Imani', at(-36, '17:25:00'), { share: 0.6 })],
    },
    {
      suite: 'field-notes',
      version: 2,
      at: at(-29, '08:40:00'),
      entrants: [atlas, meridian, meridianMini, juniper],
      gradings: [grading('Imani', at(-28, '14:00:00')), grading('Tomasz', at(-27, '09:50:00'))],
    },
    {
      suite: 'writing',
      version: 2,
      at: at(-21, '13:10:00'),
      entrants: [atlas, atlasHigh, meridian, meridianHigh, juniper],
      gradings: [grading('Tomasz', at(-20, '10:15:00')), grading('Noor', at(-18, '15:40:00'))],
    },
    {
      suite: 'field-notes',
      version: 2,
      at: at(-13, '09:25:00'),
      entrants: [atlasHigh, atlasSmall, meridianHigh],
      taskIds: [fieldTasks.slug.id, fieldTasks.tags.id],
      gradings: [grading('Imani', at(-12, '12:30:00'), { share: 0.7 })],
    },
    {
      suite: 'storefronts',
      version: 1,
      at: at(-9, '16:00:00'),
      entrants: [atlasHigh, atlasSmall, meridianHigh],
      gradings: [grading('Noor', at(-8, '09:35:00'))],
    },
    {
      suite: 'writing',
      version: 2,
      at: at(-5, '11:45:00'),
      entrants: [atlas, atlasSmall, meridian, meridianMini, juniper],
      gradings: [
        grading('Imani', at(-4, '10:10:00')),
        grading('Noor', at(-4, '18:20:00'), { share: 0.4, submitted: false }),
      ],
    },
    { suite: 'field-notes', version: 2, at: at(-1, '14:05:00'), entrants: [atlas, meridian, juniper], gradings: [] },
  ] satisfies Omit<RunStory, 'requestId'>[]
).map((run, index) => ({ ...run, requestId: id(5, index + 1) }));

/** What a grader decides about one result, or nothing for the part they never reached. */
export function judge(
  grading: Pick<GradingStory, 'requestId' | 'grader' | 'share'>,
  result: { model: string; effort: string; taskId: string },
  criterion: { id: string; control: Control },
): { kind: 'skipped' } | { kind: 'graded'; selection: z.infer<typeof RatingSelection> } | undefined {
  const key = [RANDOM_SEED, grading.requestId, result.model, result.effort, result.taskId, criterion.id];
  if (chance(...key, 'reached') >= grading.share) return undefined;
  if (chance(...key, 'skipped') < 0.03) return { kind: 'skipped' };
  const lenience = (chance(RANDOM_SEED, grading.grader) - 0.5) * 12;
  const score = Math.min(
    98,
    Math.max(5, skillOf(result.model, result.effort) + lenience + (chance(...key) - 0.5) * 36),
  );
  return { kind: 'graded', selection: select(criterion.control, score) };
}
export function select(control: Control, score: number): z.infer<typeof RatingSelection> {
  switch (control) {
    case 'stars-5':
      return { control, value: Math.max(1, Math.round(score / 20)) };
    case 'slider-10':
      return { control, value: Math.round(score / 10) };
    case 'slider-100':
      return { control, value: Math.round(score) };
    case 'thumbs':
      return { control, value: score >= 60 };
  }
}
export function effortOf(entrant: EntrantInput) {
  switch (entrant.harness) {
    case 'codex':
      return entrant.settings.reasoningEffort ?? 'auto';
    case 'claude':
      return entrant.settings.effort ?? 'auto';
    case 'opencode':
      return entrant.settings.variant ?? 'auto';
  }
}
