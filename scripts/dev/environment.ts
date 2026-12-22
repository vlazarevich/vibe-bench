import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { parseEnv, promisify } from 'node:util';
import { z } from 'zod';
import { ApiUrl } from '../../packages/contracts/src/access.ts';
import { acquireLocalLock } from '../local-lock.ts';

/** A failure the user can act on; printed without a stack. */
export class DevError extends Error {}

export const Mode = z.enum(['simulated', 'live']);
export type Mode = z.infer<typeof Mode>;

/** Live settings are read for one `--live` start and never copied into a worktree. */
const liveNames = ['ARTIFICIAL_ANALYSIS_API_KEY', 'VIBE_MODEL_CATALOG_URL'] as const;
/** A value, or a command that prints it, so that secrets can stay in a password manager. */
const Source = z.union([z.string().trim().min(1), z.strictObject({ command: z.string().min(1) })]);
type Source = z.infer<typeof Source>;
const MachineConfig = z.object({
  env: z.partialRecord(z.enum(['VIBE_DEV_PASSWORD', ...liveNames]), Source).default({}),
  worktreeOrigin: z.string().includes('{slot}').optional(),
  portBase: z.number().int().min(1024).max(65_000).default(4300),
  maxSlots: z.number().int().min(1).max(500).default(99),
});
type MachineConfig = z.infer<typeof MachineConfig>;

/** Everything `reset` removes lives under `data`. */
export function devPaths(root: string) {
  const data = join(root, '.local', 'dev');
  return {
    data,
    state: join(data, 'state.json'),
    dashboard: join(data, 'dashboard'),
    runner: join(data, 'runner'),
    home: join(data, 'home'),
    bin: join(data, 'bin'),
    run: join(data, 'run'),
    session: join(data, 'run', 'session'),
    logs: join(data, 'logs'),
    control: join(data, 'simulator.json'),
    scenarios: join(data, 'scenarios.json'),
  };
}

const State = z.object({
  seed: z.enum(['reference', 'empty']),
  seeded: z.boolean(),
  /** Mode the runner last ran in. */
  runnerMode: Mode.optional(),
  runtimeId: z.uuid().optional(),
  /** Set when the reference dataset is first loaded. Its history ends on the day before the anchor. */
  dataset: z
    .object({
      version: z.number().int(),
      randomSeed: z.number().int(),
      preparation: z.enum(['direct', 'workflow']),
      anchor: z.iso.date(),
    })
    .optional(),
  /** How `up` loads the dataset, kept so that an interrupted first start continues the same way. */
  preparation: z.enum(['direct', 'workflow']).optional(),
  /** The simulated graders' authority: the value of their grading cookie. */
  reviewer: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type State = z.infer<typeof State>;

export async function readOptional(path: string) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
      return undefined;
    throw error;
  }
}
export async function readState(root: string) {
  const text = await readOptional(devPaths(root).state);
  return text === undefined ? undefined : State.parse(JSON.parse(text));
}
export async function writeState(root: string, state: State) {
  await mkdir(devPaths(root).data, { recursive: true, mode: 0o700 });
  await writeFile(devPaths(root).state, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

export type Worktree = { root: string; branch: string };
/** The first entry is the primary checkout. */
export async function worktrees(root: string): Promise<Worktree[]> {
  const { stdout } = await promisify(execFile)('git', ['worktree', 'list', '--porcelain'], { cwd: root });
  return stdout.split('\n\n').flatMap((entry) => {
    const path = /^worktree (.+)$/m.exec(entry)?.[1];
    if (!path || /^(?:bare|prunable)/m.test(entry)) return [];
    return [{ root: path, branch: /^branch refs\/heads\/(.+)$/m.exec(entry)?.[1] ?? '(detached)' }];
  });
}

/** A worktree's own file replaces the primary checkout's machine defaults. */
async function machineConfig(root: string, primary: string): Promise<MachineConfig> {
  for (const directory of new Set([root, primary])) {
    const path = join(directory, '.local', 'dev.json');
    const text = await readOptional(path);
    if (text === undefined) continue;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new DevError(`${path} is not valid JSON.`);
    }
    const parsed = MachineConfig.safeParse(value);
    if (!parsed.success || parsed.data.portBase + parsed.data.maxSlots > 65_535)
      throw new DevError(`${path} has invalid settings. See docs/development.md for the supported ones.`);
    return parsed.data;
  }
  return MachineConfig.parse({});
}

/** Errors name the setting only: its value and whatever the command printed may be secret. */
async function resolveSource(name: string, source: Source, root: string) {
  let value: string;
  if (typeof source === 'string') value = source;
  else {
    const running = promisify(execFile)('sh', ['-c', source.command], { cwd: root, timeout: 60_000 });
    running.child.stdin?.end();
    try {
      value = (await running).stdout.trim();
    } catch {
      throw new DevError(`The command for ${name} in .local/dev.json failed. Run it yourself to see why.`);
    }
  }
  if (!value || /[\r\n]/.test(value)) throw new DevError(`${name} in .local/dev.json must give one non-empty line.`);
  return value;
}

/** The shell wins, then the worktree's `.env`, `.local/dev.json`, and the primary checkout's `.env`. */
export async function liveSettings(root: string, primary: string): Promise<Record<string, string>> {
  const { env } = await machineConfig(root, primary);
  const [own, shared] = await Promise.all(
    [root, primary].map(async (directory) => parseEnv((await readOptional(join(directory, '.env'))) ?? '')),
  );
  const found: Record<string, string> = {};
  for (const name of liveNames) {
    const source = env[name];
    const value =
      process.env[name] ||
      own?.[name] ||
      (source === undefined ? shared?.[name] : await resolveSource(name, source, root));
    if (value) found[name] = value;
  }
  return found;
}

export type Environment = {
  root: string;
  slot: number;
  port: number;
  origin: string;
  /** Set when the origin is remote; the dashboard then requires it. */
  password: string | undefined;
};
async function settings(root: string) {
  const env = parseEnv((await readOptional(join(root, '.env'))) ?? '');
  const slot = z.coerce
    .number()
    .int()
    .min(1)
    .safeParse(env.VIBE_DEV_SLOT || undefined);
  return { slot: slot.success ? slot.data : undefined, password: env.VIBE_DEV_PASSWORD?.trim() || undefined };
}
export async function readEnvironment(root: string, primary: string): Promise<Environment | undefined> {
  const { slot, password } = await settings(root);
  if (slot === undefined) return undefined;
  const config = await machineConfig(root, primary);
  if (slot > config.maxSlots)
    throw new DevError(`VIBE_DEV_SLOT in ${join(root, '.env')} must be at most ${config.maxSlots}.`);
  const port = config.portBase + slot;
  if (config.worktreeOrigin === undefined)
    return { root, slot, port, origin: `http://127.0.0.1:${port}`, password: undefined };
  const origin = ApiUrl.safeParse(config.worktreeOrigin.replaceAll('{slot}', String(slot)));
  if (!origin.success) throw new DevError('worktreeOrigin in .local/dev.json must be an HTTPS origin without a path.');
  if (!password) throw new DevError('VIBE_DEV_PASSWORD is missing from .env. Run scripts/dev.sh setup.');
  return { root, slot, port, origin: origin.data, password };
}

export async function portAvailable(port: number) {
  const server = createServer();
  return new Promise<boolean>((done) => {
    server.once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });
}

async function setVariables(root: string, values: Record<string, string>) {
  const path = join(root, '.env');
  let text = (await readOptional(path)) ?? '';
  for (const [name, value] of Object.entries(values)) {
    // Use the first spelling that .env parsing reads back unchanged.
    const spelling = [value, `'${value}'`, `"${value}"`, `\`${value}\``].find(
      (candidate) => parseEnv(`${name}=${candidate}\n`)[name] === value,
    );
    if (spelling === undefined) throw new DevError(`${name} mixes quotes in a way .env cannot hold.`);
    const line = new RegExp(`^${name}=.*$`, 'm');
    if (line.test(text)) text = text.replace(line, () => `${name}=${spelling}`);
    else text += `${text && !text.endsWith('\n') ? '\n' : ''}${name}=${spelling}\n`;
  }
  await writeFile(path, text, { mode: 0o600 });
  await chmod(path, 0o600);
}

/** Gives the worktree a slot no other worktree holds, and a password when it is reachable remotely. */
export async function prepareEnvironment(root: string, all: Worktree[]): Promise<Environment> {
  const primary = all[0]?.root ?? root;
  const { stdout } = await promisify(execFile)('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: root,
  });
  const release = await waitForLock(await realpath(stdout.trim()));
  try {
    const config = await machineConfig(root, primary);
    const others = await Promise.all(
      all
        .filter((other) => other.root !== root)
        .map(async (other) => ({ root: other.root, ...(await settings(other.root)) })),
    );
    let { slot, password } = await settings(root);
    const holder = slot === undefined ? undefined : others.find((other) => other.slot === slot);
    if (holder) {
      // A copied .env brings another worktree's slot and password with it.
      if ((await readState(root)) === undefined) slot = password = undefined;
      else if ((await readState(holder.root)) !== undefined)
        throw new DevError(
          `Slot ${slot} is also used by ${holder.root}. Remove VIBE_DEV_SLOT from this worktree's .env to get a new address.`,
        );
    }
    const values: Record<string, string> = {};
    if (slot === undefined) {
      for (let candidate = 1; candidate <= config.maxSlots && slot === undefined; candidate++)
        if (!others.some((other) => other.slot === candidate) && (await portAvailable(config.portBase + candidate)))
          slot = candidate;
      if (slot === undefined) throw new DevError(`All ${config.maxSlots} development slots are in use.`);
      values.VIBE_DEV_SLOT = String(slot);
    }
    if (config.worktreeOrigin !== undefined && !password) {
      const source = config.env.VIBE_DEV_PASSWORD;
      values.VIBE_DEV_PASSWORD =
        source === undefined
          ? randomBytes(18).toString('base64url')
          : await resolveSource('VIBE_DEV_PASSWORD', source, root);
    }
    if (Object.keys(values).length) await setVariables(root, values);
    const environment = await readEnvironment(root, primary);
    if (!environment) throw new DevError('Worktree settings could not be saved to .env.');
    return environment;
  } finally {
    await release();
  }
}
async function waitForLock(directory: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await acquireLocalLock(directory);
    } catch (error) {
      if (attempt >= 100) throw error;
      await setTimeout(100);
    }
  }
}
