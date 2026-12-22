import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { EnrollmentCommand, RuntimeConfiguration } from '../../packages/contracts/src/access.ts';
import { DashboardRuns, DashboardRuntimes } from '../../packages/contracts/src/dashboard.ts';
import { checkExecutable } from '../../apps/runner/src/executables.ts';
import { unusedPort } from '../local-database.ts';
import { DashboardClient } from './client.ts';
import {
  devPaths,
  DevError,
  portAvailable,
  readOptional,
  type Environment,
  type Mode,
  type State,
} from './environment.ts';
import { buildRepository, repositoryAddress } from './repository.ts';
import { readControl } from './simulator.ts';
import { running, startService, stopService, waitUntilReady } from './processes.ts';

const harnesses = ['codex', 'claude', 'opencode'];

/**
 * Child processes get a fixed set of variables, so credentials, database settings, and proxies in
 * the caller's shell cannot reach them. A private home hides harness logins.
 */
function baseEnvironment(root: string): NodeJS.ProcessEnv {
  const kept = ['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'USER', 'LOGNAME'];
  return {
    ...Object.fromEntries(kept.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))),
    PATH: [dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter),
    HOME: devPaths(root).home,
    NODE_ENV: 'development',
  };
}

function dashboardEnvironment(
  environment: Environment,
  mode: Mode,
  ports: { workerPort: number; linkPort: number },
  live: Record<string, string>,
) {
  const env: NodeJS.ProcessEnv = {
    ...baseEnvironment(environment.root),
    VIBE_DEV_MODE: mode,
    VIBE_LOCAL_ROOT: devPaths(environment.root).dashboard,
    VIBE_HOST: '127.0.0.1',
    VIBE_PORT: String(environment.port),
    VIBE_WORKER_HOST: '127.0.0.1',
    VIBE_WORKER_PORT: String(ports.workerPort),
    VIBE_DEV_LINK_PORT: String(ports.linkPort),
    VIBE_DEV_CONTROL: devPaths(environment.root).control,
  };
  if (environment.password)
    Object.assign(env, {
      VIBE_APP_PASSWORD: environment.password,
      VIBE_PUBLIC_URL: environment.origin,
      VIBE_TRUSTED_PROXY: '127.0.0.1,::1',
    });
  if (mode === 'live') Object.assign(env, live);
  return env;
}

function runnerEnvironment(root: string, mode: Mode): NodeJS.ProcessEnv {
  const browsers =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ms-playwright');
  if (mode === 'live')
    return {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !/^(?:VIBE_|PG|POSTGRES_|DATABASE_URL|ARTIFICIAL_ANALYSIS_)/.test(name),
        ),
      ),
      PATH: `${devPaths(root).bin}${delimiter}${process.env.PATH ?? ''}`,
      PLAYWRIGHT_BROWSERS_PATH: browsers,
      ...repositoryAddress(root, process.env),
    };
  const base = baseEnvironment(root);
  // Repository tasks may use local repositories. Other addresses fail at a closed port instead of reaching the network.
  const closed = 'http://127.0.0.1:9';
  return {
    ...base,
    PATH: `${devPaths(root).bin}${delimiter}${base.PATH}`,
    PLAYWRIGHT_BROWSERS_PATH: browsers,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file:http:https',
    ...repositoryAddress(root),
    ...Object.fromEntries(
      ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].map((name) => [
        name,
        closed,
      ]),
    ),
    no_proxy: '127.0.0.1,localhost,::1',
    NO_PROXY: '127.0.0.1,localhost,::1',
  };
}

/**
 * The runner always finds harnesses in the environment's own directory and saves those paths with
 * unfinished work. Each wrapper runs what the current mode allows, so saved work cannot reach a
 * real harness after switching back to simulation.
 */
async function installHarnesses(root: string, mode: Mode) {
  const { bin } = devPaths(root);
  await rm(bin, { recursive: true, force: true });
  await mkdir(bin, { recursive: true });
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const simulator = fileURLToPath(new URL('./simulated-harness.mjs', import.meta.url));
  for (const name of harnesses) {
    let command: string;
    let setup = '';
    if (mode === 'simulated') {
      setup = `export SIMULATOR_CONTROL=${quote(devPaths(root).control)}\n`;
      command = `${quote(process.execPath)} ${quote(simulator)} ${name}`;
    } else {
      const executable = await checkExecutable(name).catch(() => undefined);
      if (!executable) continue;
      command = quote(executable);
    }
    await writeFile(join(bin, name), `#!/bin/sh\n${setup}exec ${command} "$@"\n`);
    await chmod(join(bin, name), 0o755);
  }
}

export async function startDashboard(environment: Environment, mode: Mode, live: Record<string, string>) {
  const { root, port } = environment;
  if (!(await portAvailable(port)))
    throw new DevError(
      `Port ${port} is used by another process. Stop it, or remove VIBE_DEV_SLOT from .env to get a new address.`,
    );
  await mkdir(devPaths(root).home, { recursive: true, mode: 0o700 });
  await promisify(execFile)(
    process.execPath,
    ['node_modules/vite/bin/vite.js', 'build', '--config', 'apps/web/vite.config.ts'],
    {
      cwd: root,
      env: baseEnvironment(root),
    },
  ).catch((error: unknown) => {
    throw new DevError(
      `The web build failed.\n${error instanceof Error && 'stderr' in error ? String(error.stderr) : String(error)}`,
    );
  });
  const ports = { workerPort: await unusedPort(), linkPort: await unusedPort() };
  await startService(
    root,
    'dashboard',
    ['scripts/dev/dashboard.ts'],
    dashboardEnvironment(environment, mode, ports, live),
    {
      mode,
      ...ports,
    },
  );
  const client = new DashboardClient(environment);
  try {
    // Creating the database can take a while on a slow disk.
    await waitUntilReady(root, 'dashboard', () => client.healthy(), 120_000);
  } catch (error) {
    await stopService(root, 'dashboard');
    throw error;
  }
}

/** Whether a scenario has cut the runner off. The simulated network does not exist in live mode. */
export const disconnected = (root: string, mode: Mode) =>
  mode === 'simulated' && readControl(devPaths(root).control).link === 'down';

/** Pending work belongs to the mode it was created in. */
export async function requireFinishedWork(client: DashboardClient, state: State, mode: Mode) {
  if (state.runnerMode === undefined || state.runnerMode === mode || !state.runtimeId) return;
  const pending = (await client.get('/api/dashboard/runs', DashboardRuns)).filter(
    (run) => run.runtimeId === state.runtimeId && run.source === 'live' && ['queued', 'running'].includes(run.state),
  );
  if (pending.length)
    throw new DevError(
      `Unfinished ${state.runnerMode} runs would continue in ${mode} mode: ${pending.map((run) => `#${run.number}`).join(', ')}. ` +
        `Cancel them in Runs at ${client.environment.origin}, or let them finish in ${state.runnerMode} mode. Then retry.`,
    );
}

export async function readRunner(root: string) {
  const text = await readOptional(join(devPaths(root).runner, 'config.json'));
  return text === undefined ? undefined : RuntimeConfiguration.parse(JSON.parse(text));
}

/** Whether the dashboard accepts the runner's credential. Asks the dashboard directly, whatever the simulated network does. */
export async function runnerCredentials(root: string) {
  const [configuration, dashboard] = [await readRunner(root), await running(root, 'dashboard')];
  if (!configuration || !dashboard?.workerPort) return false;
  const { status } = await fetch(`http://127.0.0.1:${dashboard.workerPort}/api/worker/status`, {
    headers: { authorization: `Bearer ${configuration.credentialId}.${configuration.secret}` },
  });
  if (status !== 200 && status !== 401) throw new DevError(`The dashboard rejected the runner with HTTP ${status}.`);
  return status === 200;
}

async function pairRunner(
  client: DashboardClient,
  state: State,
  save: (state: State) => Promise<void>,
  apiUrl: string,
  env: NodeJS.ProcessEnv,
) {
  const { root } = client.environment;
  const Enrollment = z.object({ command: z.string(), runtimeId: z.uuid() });
  const enroll = (target: unknown) => client.attempt('POST', '/api/runtime-enrollments', { target });
  // Keeping the runtime's identity keeps its history and queued runs.
  let response = await enroll(state.runtimeId ? { kind: 'replace', runtimeId: state.runtimeId } : { kind: 'new' });
  if (response.status === 404) response = await enroll({ kind: 'new' });
  if (response.status !== 200) throw new DevError(`Runner enrollment failed with HTTP ${response.status}.`);
  const { command, runtimeId } = Enrollment.parse(JSON.parse(response.body));
  const enrollment = EnrollmentCommand.parse(
    JSON.parse(Buffer.from(command.split(' ').at(-1) ?? '', 'base64url').toString()),
  );
  const token = Buffer.from(JSON.stringify({ ...enrollment, apiUrl })).toString('base64url');
  state.runtimeId = runtimeId;
  await save(state);
  await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', 'apps/runner/src/cli-main.ts', '--state-dir', devPaths(root).runner, 'pair', token],
    {
      cwd: root,
      env,
    },
  ).catch((error: unknown) => {
    // The command line holds the enrollment token, so only the runner's own message is shown.
    throw new DevError(
      `Runner pairing failed.\n${error instanceof Error && 'stderr' in error ? String(error.stderr) : ''}`,
    );
  });
}

export async function startRunner(client: DashboardClient, state: State, save: (state: State) => Promise<void>) {
  const { root } = client.environment;
  const dashboard = await running(root, 'dashboard');
  if (!dashboard?.workerPort)
    throw new DevError('The dashboard is not running. Start the environment with scripts/dev.sh up.');
  if (await running(root, 'runner')) return;
  const { mode } = dashboard;
  await requireFinishedWork(client, state, mode);
  await installHarnesses(root, mode);
  await buildRepository(root);
  const env = runnerEnvironment(root, mode);
  const apiUrl = `http://127.0.0.1:${(mode === 'simulated' && dashboard.linkPort) || dashboard.workerPort}`;
  state.runnerMode = mode;
  await save(state);
  let configuration = await readRunner(root);
  if (configuration && !(await runnerCredentials(root))) configuration = undefined;
  const offline = disconnected(root, mode);
  if (!configuration && offline)
    throw new DevError(
      'The runner has to pair again, but a scenario has disconnected it. Reconnect it with scripts/dev.sh scenario next runner-outage, then retry.',
    );
  if (!configuration) await pairRunner(client, state, save, apiUrl, env);
  else if (configuration.apiUrl !== apiUrl)
    // The worker listener gets a free port at each start.
    await writeFile(join(devPaths(root).runner, 'config.json'), JSON.stringify({ ...configuration, apiUrl }), {
      mode: 0o600,
    });
  const started = Date.now();
  await startService(
    root,
    'runner',
    ['apps/runner/src/cli-main.ts', '--state-dir', devPaths(root).runner, 'run'],
    env,
    { mode },
  );
  if (offline) {
    process.stderr.write(
      'The runner started, but a scenario has disconnected it. See scripts/dev.sh scenario status.\n',
    );
    return;
  }
  try {
    await waitUntilReady(
      root,
      'runner',
      async () => {
        const runtime = (await client.get('/api/dashboard/runtimes', DashboardRuntimes)).find(
          (item) => item.id === state.runtimeId,
        );
        return runtime?.lastSeen != null && Date.parse(runtime.lastSeen) > started && runtime.state !== 'offline';
      },
      90_000,
    );
  } catch (error) {
    await stopService(root, 'runner');
    throw error;
  }
}
