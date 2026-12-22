import { execFile, spawn } from 'node:child_process';
import { mkdir, open, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { devPaths, DevError, Mode, readOptional } from './environment.ts';

export type Service = 'dashboard' | 'runner';
/** The kernel start time distinguishes our process from a later one with the same PID. */
const ProcessRecord = z.object({
  pid: z.number().int().positive(),
  start: z.string(),
  mode: Mode,
  workerPort: z.number().int().optional(),
  /** Simulated network between the runner and the dashboard. */
  linkPort: z.number().int().optional(),
});
export type ProcessRecord = z.infer<typeof ProcessRecord>;

async function processInfo(pid: number | string) {
  const text = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => undefined);
  // The command name is in parentheses and may itself contain spaces.
  const fields = text?.slice(text.lastIndexOf(')') + 2).split(' ');
  if (!fields || fields[0] === 'Z') return undefined;
  return { parent: Number(fields[1]), start: fields[19] ?? '' };
}
const alive = async (record: ProcessRecord) => (await processInfo(record.pid))?.start === record.start;
const recordPath = (root: string, service: Service) => join(devPaths(root).run, `${service}.json`);
export const logPath = (root: string, service: Service) => join(devPaths(root).logs, `${service}.log`);

export async function running(root: string, service: Service): Promise<ProcessRecord | undefined> {
  const text = await readOptional(recordPath(root, service));
  if (text === undefined) return undefined;
  const record = ProcessRecord.parse(JSON.parse(text));
  return (await alive(record)) ? record : undefined;
}

export async function logTail(root: string, service: Service, lines = 20) {
  const text = (await readOptional(logPath(root, service))) ?? '';
  return text
    .split('\n')
    .filter((line) => line && line !== IDLE)
    .slice(-lines)
    .join('\n');
}
/** The runner reports every empty poll; those lines hide everything else. */
export const IDLE = '{"kind":"idle"}';

/**
 * Terminals and agent sessions can run in a systemd scope whose processes all stop with it, detached
 * or not. A scope of its own keeps the service running. systemd-run replaces itself with the command,
 * so the PID stays the same. Without a systemd user manager, the detached process is enough.
 */
async function outlivingCaller(service: Service, command: string[], env: NodeJS.ProcessEnv) {
  const scope = [
    'systemd-run',
    '--user',
    '--scope',
    '--collect',
    '--quiet',
    `--description=Vibe bench development ${service}`,
    '--',
  ];
  const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
  if (!(await stat(join(runtime, 'systemd/private')).catch(() => undefined))) return { command, env };
  try {
    await promisify(execFile)(scope[0]!, [...scope.slice(1), 'true'], { timeout: 10_000 });
  } catch {
    process.stderr.write(
      `Warning: systemd could not give the ${service} its own scope. It may stop when this terminal or agent session ends.\n`,
    );
    return { command, env };
  }
  // systemd-run needs the session bus; the service only keeps variables it was given.
  const bus = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].filter(
    (name) => env[name] === undefined && process.env[name] !== undefined,
  );
  return {
    command: [...scope, 'env', ...bus.flatMap((name) => ['-u', name]), ...command],
    env: { ...env, ...Object.fromEntries(bus.map((name) => [name, process.env[name]])) },
  };
}

export async function startService(
  root: string,
  service: Service,
  args: string[],
  env: NodeJS.ProcessEnv,
  details: Pick<ProcessRecord, 'mode' | 'workerPort' | 'linkPort'>,
) {
  const paths = devPaths(root);
  await mkdir(paths.logs, { recursive: true });
  await mkdir(paths.run, { recursive: true });
  const path = logPath(root, service);
  if (((await stat(path).catch(() => undefined))?.size ?? 0) > 5_000_000) await truncate(path);
  await using log = await open(path, 'a', 0o600);
  const launch = await outlivingCaller(service, [process.execPath, '--import', 'tsx', ...args], env);
  const child = spawn(launch.command[0]!, launch.command.slice(1), {
    cwd: root,
    env: launch.env,
    detached: true,
    stdio: ['ignore', log.fd, log.fd],
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  const info = await processInfo(child.pid!);
  if (!info) throw new DevError(`The ${service} exited immediately.\n${await logTail(root, service)}`);
  const record: ProcessRecord = { pid: child.pid!, start: info.start, ...details };
  await writeFile(recordPath(root, service), JSON.stringify(record), { mode: 0o600 });
  return record;
}

export async function waitUntilReady(root: string, service: Service, check: () => Promise<boolean>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!(await running(root, service)))
      throw new DevError(`The ${service} stopped while starting.\n${await logTail(root, service)}`);
    if (await check()) return;
    if (Date.now() > deadline)
      throw new DevError(
        `The ${service} was not ready after ${timeoutMs / 1000} seconds.\n${await logTail(root, service)}`,
      );
    await setTimeout(150);
  }
}

async function descendants(pid: number): Promise<number[]> {
  const parents = new Map<number, number>();
  for (const name of await readdir('/proc'))
    if (/^\d+$/.test(name)) {
      const info = await processInfo(name);
      if (info) parents.set(Number(name), info.parent);
    }
  const found = [pid];
  for (const parent of found) for (const [child, owner] of parents) if (owner === parent) found.push(child);
  return found.slice(1);
}
function signal(pid: number, name: NodeJS.Signals) {
  try {
    process.kill(pid, name);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

export async function stopService(root: string, service: Service) {
  const record = await running(root, service);
  if (record) {
    signal(record.pid, 'SIGTERM');
    // The dashboard allows PostgreSQL 40 seconds to shut down.
    const deadline = Date.now() + (service === 'dashboard' ? 60_000 : 20_000);
    while ((await alive(record)) && Date.now() < deadline) await setTimeout(50);
    if (await alive(record)) {
      // The database worker is left out: it stops PostgreSQL cleanly once its owner is gone.
      const orphans = service === 'runner' ? await descendants(record.pid) : [];
      signal(record.pid, 'SIGKILL');
      for (const pid of orphans) signal(pid, 'SIGKILL');
      process.stderr.write(`The ${service} did not stop in time and was killed.\n`);
    }
  }
  if (service === 'dashboard') await databaseStopped(root);
  await rm(recordPath(root, service), { force: true });
  return record !== undefined;
}

/** A killed dashboard leaves its database worker shutting down; its files are in use until that ends. */
async function databaseStopped(root: string) {
  const path = join(devPaths(root).dashboard, 'postgres', 'postmaster.pid');
  const deadline = Date.now() + 45_000;
  for (;;) {
    const pid = (await readOptional(path))?.split('\n')[0];
    if (!pid) return;
    // A stale file can name an unrelated process, so check what the process is working in.
    const command = (await readOptional(`/proc/${pid}/cmdline`).catch(() => '')) ?? '';
    if (!command.includes(devPaths(root).dashboard)) return;
    if (Date.now() > deadline)
      throw new DevError('PostgreSQL is still running for this environment. Data was not changed.');
    await setTimeout(100);
  }
}
