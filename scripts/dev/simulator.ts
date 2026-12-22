/**
 * Behavior of the simulated models. The harness stand-in plays it to the real runner, and direct
 * loading uses it to write the same results without one. Everything here is a pure function of its
 * inputs, except the control file, through which scenarios cause external events.
 */
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import type { TaskIO } from '../../packages/contracts/src/task-io.ts';

export type HarnessName = 'codex' | 'claude' | 'opencode';
export type SimulatedModel = {
  id: string;
  name: string;
  harness: HarnessName;
  creator: string;
  open: boolean;
  parameters: number;
  /** Drives grades and whether code passes its checks. */
  skill: number;
  /** Typical seconds for one task in the reference history. */
  seconds: number;
  /** Task kinds this model always fails, with the harness's message. */
  fails: Partial<Record<string, string>>;
};
/** Fictional models. The `sim-` prefix keeps their results recognizable next to live ones. */
export const simulatedModels: SimulatedModel[] = [
  {
    id: 'sim-atlas-large',
    name: 'Atlas Large (simulated)',
    harness: 'codex',
    creator: 'Atlas Works',
    open: false,
    parameters: 420,
    skill: 84,
    seconds: 48,
    fails: {},
  },
  {
    id: 'sim-atlas-small',
    name: 'Atlas Small (simulated)',
    harness: 'codex',
    creator: 'Atlas Works',
    open: false,
    parameters: 30,
    skill: 61,
    seconds: 14,
    fails: { 'coding-feature': 'context limit reached' },
  },
  {
    id: 'sim-meridian',
    name: 'Meridian (simulated)',
    harness: 'claude',
    creator: 'Meridian Labs',
    open: false,
    parameters: 180,
    skill: 80,
    seconds: 35,
    fails: {},
  },
  {
    id: 'sim-meridian-mini',
    name: 'Meridian Mini (simulated)',
    harness: 'claude',
    creator: 'Meridian Labs',
    open: false,
    parameters: 10,
    skill: 56,
    seconds: 9,
    fails: { 'image-editing': 'image tools are not supported by this model' },
  },
  {
    id: 'opencode-go/sim-juniper',
    name: 'Juniper (simulated)',
    harness: 'opencode',
    creator: 'Juniper Collective',
    open: true,
    parameters: 70,
    skill: 69,
    seconds: 27,
    fails: { 'image-understanding': 'image input is not supported by this model' },
  },
];
const effortBonus: Partial<Record<string, number>> = { low: -5, high: 6, xhigh: 8, max: 9 };
/** A repeatable number from 0 to 1 for these inputs. */
export function chance(...parts: (string | number)[]) {
  return createHash('sha256').update(parts.join('\n')).digest().readUInt32BE() / 2 ** 32;
}
export function skillOf(model: string, effort: string) {
  return (simulatedModels.find((item) => item.id === model)?.skill ?? 65) + (effortBonus[effort] ?? 0);
}

/** External state that outlives processes. Written by scenarios only. */
export type Control = {
  /** Whether the runner's network reaches the dashboard. */
  link: 'up' | 'down';
  /** Harnesses whose provider returns errors. */
  failing: HarnessName[];
  /** Attempts whose answers wait until they are removed from this list. */
  held: string[];
  /** While a scenario creates a run, whose attempts have no IDs yet, only these runs are answered. */
  onlyRuns: string[] | null;
};
export const calm: Control = { link: 'up', failing: [], held: [], onlyRuns: null };
/** Whether the attempt with this workspace has to wait. The path is the runner's own, `work/<run>/<attempt>/workspace`. */
export function isHeld({ held, onlyRuns }: Control, workspace: string) {
  const [, run, attempt] = /\/work\/([^/]+)\/([^/]+)\/workspace(?:\/|$)/.exec(workspace) ?? [];
  return (
    run !== undefined &&
    attempt !== undefined &&
    (held.includes(attempt) || (onlyRuns !== null && !onlyRuns.includes(run)))
  );
}
export function readControl(path: string | undefined): Control {
  if (!path) return calm;
  try {
    return { ...calm, ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<Control>) };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return calm;
    throw error;
  }
}
export function writeControl(path: string, control: Control) {
  writeFileSync(`${path}.next`, JSON.stringify(control), { mode: 0o600 });
  renameSync(`${path}.next`, path);
}

type Invocation = {
  harness: HarnessName;
  model: string;
  effort: string;
  /** The task's prompt without the runner's own instructions. */
  task: string;
  kind: string;
  io: Pick<TaskIO, 'outputs' | 'browser'>;
};
export type Answer =
  | { kind: 'failed'; stderr: string }
  | { kind: 'completed'; text: string; files: { path: string; bytes: Buffer }[]; stdout: string };

export const executableVersion = (harness: HarnessName) =>
  `${harness} ${harness === 'opencode' ? '2' : '0'}.0.0-simulated`;
/** Only Claude Code reports which model answered. */
export const observedModel = (harness: HarnessName, model: string) => (harness === 'claude' ? model : null);

export function simulate({ harness, model, effort, task, kind, io }: Invocation): Answer {
  const problem = simulatedModels.find((item) => item.id === model)?.fails[kind];
  if (problem) return { kind: 'failed', stderr: `${harness}: ${problem}\n` };
  const seed = createHash('sha256').update(`${model}\n${effort}\n${task}`).digest();
  const skilled = skillOf(model, effort) + chance(model, effort, task) * 20 > 78;
  const files = io.outputs.map((output) => ({ path: output.path, bytes: file(output, task, seed, skilled) }));
  if (kind.startsWith('coding-') && !files.length)
    files.push({ path: 'simulated-change.txt', bytes: Buffer.from(prose(task, seed)) });
  const text = kind === 'browser-scenario' ? JSON.stringify({ steps: browserSteps(io.browser) }) : prose(task, seed);
  const usage = {
    input: 900 + Math.ceil(task.length / 4),
    output: Math.ceil((text.length + files.reduce((sum, item) => sum + item.bytes.length, 0)) / 4),
  };
  let events: unknown[];
  if (harness === 'codex')
    events = [{ type: 'turn.completed', usage: { input_tokens: usage.input, output_tokens: usage.output } }];
  else if (harness === 'claude')
    events = [
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: text,
        modelUsage: { [model]: { inputTokens: usage.input, outputTokens: usage.output } },
      },
    ];
  else
    events = [
      { type: 'text', part: { text } },
      { type: 'step_finish', part: { reason: 'stop', tokens: usage } },
    ];
  return { kind: 'completed', text, files, stdout: events.map((event) => `${JSON.stringify(event)}\n`).join('') };
}

export const samplePage = 'site/index.html';
/** The sample page has a known control; any other page is only photographed. */
export function browserSteps(browser: TaskIO['browser']) {
  const screenshot = { kind: 'screenshot', path: 'page.png' };
  return browser?.kind === 'local' && browser.entry === samplePage
    ? [{ kind: 'click', selector: '#add' }, { kind: 'expect-text', selector: '#count', text: '1' }, screenshot]
    : [screenshot];
}

function prose(task: string, seed: Buffer) {
  const openings = [
    'Here is a short draft.',
    'A direct answer first.',
    'Two points matter here.',
    'One way to approach this:',
  ];
  const details = [
    'It keeps the wording plain and the structure easy to scan.',
    'The main tradeoff is brevity against detail, and this version favours brevity.',
    'It assumes a reader who is new to the subject.',
    'The last step can be dropped if time is short.',
  ];
  const [a = 0, b = 0, c = 0] = seed;
  return `${openings[a % 4]}\n\nTask: ${task.trim().slice(0, 200)}\n\n${details[b % 4]} ${details[(b + 1 + (c % 3)) % 4]}`;
}
/** Solutions for the sample repository's coding tasks. The flawed ones fail one of its checks. */
const solutions: Partial<Record<string, { good: string; flawed: string }>> = {
  'src/slug.js': {
    good: `/** Turns a note title into a file name. */\nexport function slug(title) {\n  return title\n    .normalize('NFKD')\n    .replace(/\\p{M}/gu, '')\n    .toLowerCase()\n    .replace(/[^a-z0-9]+/g, '-')\n    .replace(/^-|-$/g, '');\n}\n`,
    flawed: `/** Turns a note title into a file name. */\nexport function slug(title) {\n  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');\n}\n`,
  },
  'src/tags.js': {
    good: `/** Lists the distinct #tags in a note, in order of appearance. */\nexport function tags(note) {\n  return [...new Set([...note.matchAll(/#([a-z][a-z0-9-]*)/gi)].map((match) => match[1].toLowerCase()))];\n}\n`,
    flawed: `/** Lists the #tags in a note. */\nexport function tags(note) {\n  return [...note.matchAll(/#([a-z][a-z0-9-]*)/gi)].map((match) => match[1].toLowerCase());\n}\n`,
  },
};
function file(output: { path: string; kind: string }, task: string, seed: Buffer, skilled: boolean) {
  if (output.kind === 'image') return png(seed);
  const solution = solutions[output.path];
  if (solution) return Buffer.from(skilled ? solution.good : solution.flawed);
  if (output.kind === 'code') return Buffer.from(`export const answer = ${seed[0]};\n`);
  if (output.kind !== 'html') return Buffer.from(`${prose(task, seed)}\n`);
  const escaped = task
    .trim()
    .slice(0, 200)
    .replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);
  return Buffer.from(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Simulated page</title>
<style>body{font:16px/1.5 system-ui;margin:0;background:hsl(${seed[0]} 40% 96%)}main{max-width:36rem;margin:10vh auto;padding:2rem;background:#fff;border-radius:12px}button{font:inherit;padding:.5rem 1rem;border:0;border-radius:8px;color:#fff;background:hsl(${seed[0]} 60% 35%)}</style>
<main><h1>Simulated page</h1><p>${escaped}</p><button onclick="count.textContent=Number(count.textContent)+1">Clicked <span id="count">0</span> times</button></main>
</html>
`);
}
/** A 320×200 gradient whose colours come from the seed. */
export function png(seed: Buffer) {
  const [width, height] = [320, 200];
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = y * (width * 3 + 1) + 1 + x * 3;
      const blend = (x / width + y / height) / 2;
      for (let channel = 0; channel < 3; channel++)
        rows[at + channel] = Math.round((seed[channel] ?? 0) * (1 - blend) + (seed[channel + 3] ?? 0) * blend);
    }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}
