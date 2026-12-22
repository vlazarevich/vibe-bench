import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 50_000_000 });

/** Identifies every file Git does not ignore, committed or not, and the installed dependencies. */
export function digestInputs() {
  const digest = createHash('sha256');
  const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean);
  for (const file of [...new Set(files)].sort()) {
    const stats = lstatSync(file, { throwIfNoEntry: false });
    if (!stats) continue;
    const content = stats.isSymbolicLink() ? readlinkSync(file) : readFileSync(file);
    digest.update(`${file}\0${stats.mode & 0o111 ? 'x' : '-'}${content.length}\0`).update(content);
  }
  const installed = 'node_modules/.pnpm/lock.yaml';
  digest.update(existsSync(installed) ? readFileSync(installed) : 'not installed');
  return digest.digest('hex');
}

/** These differ between runs of the same command, or only describe the terminal. */
const incidental =
  /^(?:_|PWD|OLDPWD|INIT_CWD|SHLVL|COLUMNS|LINES|GITHUB_STEP_SUMMARY|npm_command|npm_lifecycle_\w+|npm_package_\w+)$/;
/** Any other variable might change a result: Vitest, for example, rejects `.only` when CI is set. */
export function digestEnvironment(variables: NodeJS.ProcessEnv) {
  const relevant = Object.entries(variables).filter(([name]) => !incidental.test(name));
  return createHash('sha256').update(JSON.stringify(relevant.sort())).digest('hex').slice(0, 16);
}

export const revision = () => ({
  revision: git('rev-parse', 'HEAD').trim(),
  uncommitted: git('status', '--porcelain') !== '',
});

const Step = z.object({
  name: z.string(),
  /** Test files that were selected, or null for all of them. */
  files: z.array(z.string()).nullable(),
  result: z.enum(['passed', 'failed', 'skipped']),
  seconds: z.number(),
  /** When the reused result was produced. */
  reused: z.iso.datetime().optional(),
});
export type Step = z.infer<typeof Step>;
export const CheckRecord = z.object({
  command: z.enum(['fast', 'affected', 'all']),
  startedAt: z.iso.datetime(),
  revision: z.string(),
  uncommitted: z.boolean(),
  inputs: z.string(),
  /** False when files changed while the checks ran, so the result describes no single state. */
  stable: z.boolean(),
  environment: z.string(),
  result: z.enum(['passed', 'failed']),
  seconds: z.number(),
  steps: z.array(Step),
});
export type CheckRecord = z.infer<typeof CheckRecord>;

export async function readRecords(path: string): Promise<CheckRecord[]> {
  const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  // Records from another version of this file are not evidence.
  return text.split('\n').flatMap((line) => {
    try {
      return [CheckRecord.parse(JSON.parse(line))];
    } catch {
      return [];
    }
  });
}
export async function saveRecord(path: string, record: CheckRecord) {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`);
}

/** When an earlier run already passed this step for the same inputs and environment. */
export function matching(
  records: CheckRecord[],
  wanted: Pick<CheckRecord, 'inputs' | 'environment'> & Pick<Step, 'name' | 'files'>,
) {
  for (const record of records.toReversed()) {
    if (!record.stable || record.inputs !== wanted.inputs || record.environment !== wanted.environment) continue;
    const step = record.steps.find((candidate) => candidate.name === wanted.name && candidate.result !== 'skipped');
    if (!step) continue;
    if (step.result === 'failed') return undefined;
    if (step.files === null || wanted.files?.every((file) => step.files?.includes(file)))
      return step.reused ?? record.startedAt;
  }
  return undefined;
}
