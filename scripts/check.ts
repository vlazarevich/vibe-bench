import { spawn } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { delimiter, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { selectChanges, type Selection } from './affected.ts';
import {
  digestEnvironment,
  digestInputs,
  matching,
  readRecords,
  revision,
  saveRecord,
  type CheckRecord,
  type Step,
} from './check-inputs.ts';

const usage = `Usage: pnpm check:fast | pnpm check:affected | pnpm check

  --base <ref>  With check:affected, the branch to compare with. Default: origin/main.
  --plan        Print what would run and why, and run nothing.
  --reuse       Skip checks that already passed here for exactly these files and dependencies.
`;
const history = '.artifacts/checks/history.jsonl';

type Check = { name: string; files: string[] | null; command: string[]; reusable: boolean };
const check = (name: string, command: string[], files: string[] | null = null, reusable = true): Check => ({
  name,
  files,
  command: [...command, ...(files ?? [])],
  reusable,
});
const fast = [
  check('types', ['tsc', '--noEmit']),
  check('boundaries', ['tsx', 'scripts/check-boundaries.ts']),
  check('format and lint', ['biome', 'check', '--error-on-warnings', '.']),
];
// Builds leave files that Git ignores and later steps use, so earlier results cannot replace either.
const build = check('build', ['pnpm', 'build'], null, false);
const tests = (files: string[] | null) => check('tests', ['vitest', 'run'], files);
const browser = (files: string[] | null) => check('browser tests', ['playwright', 'test'], files);
const packaging = [
  check('runner build', ['pnpm', 'build:runtime'], null, false),
  check('compiled runner tests', ['pnpm', 'test:binary'], null, false),
];

/** Fast checks run together. The rest run in order, because each uses the machine fully by itself. */
function plan(command: CheckRecord['command'], selection: Selection | undefined): Check[] {
  if (command === 'fast') return [];
  if (command === 'all' || !selection) return [build, tests(null), browser(null)];
  const steps = selection.everything
    ? [build, tests(null), browser(null)]
    : [
        ...(selection.build ? [build] : []),
        ...(selection.tests.size ? [tests([...selection.tests.keys()])] : []),
        ...(selection.browser.size ? [browser([...selection.browser.keys()])] : []),
      ];
  return selection.packaging ? [...steps, ...packaging] : steps;
}

function explain(changed: string[], selection: Selection, base: string) {
  const lines = [`${changed.length} changed files since ${base}.`];
  if (selection.everything) lines.push(`Every test runs: ${selection.everything}.`);
  else {
    const reason = (files: string[]) =>
      files.length > 2 ? `${files[0]} and ${files.length - 1} more` : files.join(', ');
    for (const [file, reasons] of [...selection.tests, ...selection.browser])
      lines.push(`  ${file}  <- ${reason(reasons)}`);
    if (!selection.tests.size && !selection.browser.size) lines.push('  No tests are affected.');
  }
  return [...lines, ...new Set(selection.notes)].join('\n');
}

const path = [resolve('node_modules/.bin'), process.env.PATH ?? ''].join(delimiter);
function execute({ command }: Check, quiet: boolean) {
  const [executable = '', ...args] = command;
  return new Promise<{ passed: boolean; output: string }>((done) => {
    const child = spawn(executable, args, {
      env: { ...process.env, PATH: path },
      stdio: ['ignore', quiet ? 'pipe' : 'inherit', quiet ? 'pipe' : 'inherit'],
    });
    let output = '';
    child.stdout?.on('data', (chunk) => (output += chunk));
    child.stderr?.on('data', (chunk) => (output += chunk));
    child.once('error', (error) => done({ passed: false, output: error.message }));
    child.once('close', (code) => done({ passed: code === 0, output }));
  });
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: 'string' },
    plan: { type: 'boolean', default: false },
    reuse: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});
const command = (['fast', 'affected', 'all'] as const).find((name) => name === positionals[0]);
if (values.help || !command || positionals.length > 1) {
  process.stdout.write(usage);
  process.exit(values.help ? 0 : 2);
}

let selection: Selection | undefined;
if (command === 'affected') {
  const base = values.base ?? 'origin/main';
  const { changed, selection: selected } = selectChanges(base);
  selection = selected;
  process.stdout.write(`${explain(changed, selection, base)}\n`);
}
const later = plan(command, selection);
if (values.plan) {
  for (const { command: line } of [...fast, ...later]) process.stdout.write(`$ ${line.join(' ')}\n`);
  process.exit();
}

const startedAt = new Date().toISOString();
const began = performance.now();
const since = (start: number) => Math.round((performance.now() - start) / 100) / 10;
const checked = { ...revision(), inputs: digestInputs() };
// Tests read such settings, which can point to state outside the repository.
const adjusted = Object.keys(process.env).some((name) =>
  /^(?:VIBE_|PG|PLAYWRIGHT_|DATABASE_URL$|POSTGRES_URL$|NODE_OPTIONS$)/.test(name),
);
const environment = `${process.platform}-${process.arch} node ${process.version} cpus ${availableParallelism()} variables ${digestEnvironment(process.env)}`;
const records = values.reuse && !adjusted ? await readRecords(history) : [];
if (values.reuse && adjusted)
  process.stdout.write('Nothing is reused, because the environment sets variables that tests read.\n');

async function run(item: Check, quiet: boolean): Promise<Step> {
  const { name, files } = item;
  const reused = item.reusable ? matching(records, { inputs: checked.inputs, environment, name, files }) : undefined;
  if (reused) {
    process.stdout.write(`✓ ${name}: already passed at ${reused}\n`);
    return { name, files, result: 'passed', seconds: 0, reused };
  }
  if (!quiet) process.stdout.write(`\n▶ ${name}\n`);
  const start = performance.now();
  const { passed, output } = await execute(item, quiet);
  const seconds = since(start);
  process.stdout.write(
    `${passed ? '✓' : '✗'} ${name}: ${passed ? 'passed' : 'failed'} in ${seconds} s\n${passed ? '' : output}`,
  );
  return { name, files, result: passed ? 'passed' : 'failed', seconds };
}

const steps = await Promise.all(fast.map((item) => run(item, true)));
for (const item of later) {
  if (steps.some((step) => step.result === 'failed'))
    steps.push({ name: item.name, files: item.files, result: 'skipped', seconds: 0 });
  else steps.push(await run(item, false));
}

const stable = digestInputs() === checked.inputs;
// Results for files that have since changed say nothing certain about the files that are here now.
const passed = stable && steps.every((step) => step.result === 'passed');
const record: CheckRecord = {
  command,
  startedAt,
  ...checked,
  stable,
  environment,
  result: passed ? 'passed' : 'failed',
  seconds: since(began),
  steps,
};
await saveRecord(history, record);
const outcome = (step: Step) => (step.reused ? `reused from ${step.reused}` : step.result);
process.stdout.write(
  `\n${passed ? 'Passed' : 'Failed'} in ${record.seconds} s at ${record.revision.slice(0, 7)}${record.uncommitted ? ' with uncommitted changes' : ''}.\n`,
);
for (const step of steps) process.stdout.write(`  ${step.name}: ${outcome(step)}, ${step.seconds} s\n`);
if (!stable)
  process.stdout.write('Files changed while the checks ran, so no single state was checked. Run them again.\n');
if (process.env.GITHUB_STEP_SUMMARY)
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    [
      '| Check | Result | Seconds |',
      '| --- | --- | --- |',
      ...steps.map((step) => `| ${step.name} | ${outcome(step)} | ${step.seconds} |`),
      `| Total | ${record.result} | ${record.seconds} |`,
      '',
    ].join('\n'),
  );
process.exitCode = passed ? 0 : 1;
