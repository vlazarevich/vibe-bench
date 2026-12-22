import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpath, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { acquireLocalLock } from '../local-lock.ts';
import { DashboardClient } from './client.ts';
import {
  devPaths,
  DevError,
  liveSettings,
  prepareEnvironment,
  readEnvironment,
  readState,
  worktrees,
  writeState,
  type Environment,
  type Mode,
  type State,
} from './environment.ts';
import { IDLE, logPath, logTail, running, stopService, type Service } from './processes.ts';
import { observe, normalize } from './observe.ts';
import { listScenarios, nextStep, recordStart, runScenario, showHistory, showStatus } from './scenario-engine.ts';
import { seed, type Preparation } from './seed.ts';
import { disconnected, requireFinishedWork, startDashboard, startRunner } from './services.ts';

const root = await realpath(fileURLToPath(new URL('../..', import.meta.url)));
const [command, ...args] = process.argv.slice(2);
// A reader such as head may close the pipe early.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
});
const print = (text: string) => process.stdout.write(`${text}\n`);
const save = (state: State) => writeState(root, state);

function options(allowed: string[]) {
  const unknown = args.find((arg) => !allowed.includes(arg));
  if (unknown !== undefined) throw new DevError(`Unknown argument for ${command}: ${unknown}`);
  return new Set(args);
}

/** Brings the dashboard and runner to the mode, leaving services alone that already match. */
async function start(environment: Environment, state: State, mode: Mode, live: Record<string, string> = {}) {
  const client = new DashboardClient(environment);
  const current = await running(root, 'dashboard');
  if (current && current.mode !== mode) {
    await client.signIn();
    await requireFinishedWork(client, state, mode);
    await stop();
  }
  if (!current || current.mode !== mode) {
    // A runner whose dashboard died must not outlive it into another mode.
    await stopService(root, 'runner');
    await startDashboard(environment, mode, live);
  }
  await client.signIn();
  await startRunner(client, state, save);
  return client;
}
async function stop() {
  await stopService(root, 'runner');
  return stopService(root, 'dashboard');
}

async function load(client: DashboardClient, state: State, how: Preparation) {
  print(
    how === 'direct'
      ? 'Loading sample data.'
      : 'Preparing sample data with real workflows and simulated services. This takes a few minutes.',
  );
  const started = Date.now();
  await seed(client, state, save, how, print);
  Object.assign(state, { seed: 'reference', seeded: true });
  await save(state);
  await recordStart(client, state, how);
  print(`Sample data is loaded (${Math.round((Date.now() - started) / 100) / 10} seconds).`);
}

async function up(mode: Mode, empty: boolean, workflow: boolean) {
  const all = await worktrees(root);
  const environment = await prepareEnvironment(root, all);
  // Read before anything stops, so a failing command leaves the running environment alone.
  const alreadyLive = (await running(root, 'dashboard'))?.mode === 'live';
  const live = mode === 'live' && !alreadyLive ? await liveSettings(root, all[0]?.root ?? root) : {};
  let state = await readState(root);
  if (empty && state?.seed === 'reference')
    throw new DevError('This environment already has data. Use scripts/dev.sh reset --empty to start over.');
  if (empty && workflow)
    throw new DevError('--workflow says how to load sample data, so it cannot be combined with --empty.');
  if (workflow && (state?.seed === 'empty' || state?.seeded))
    throw new DevError(
      'This environment is already prepared. Use scripts/dev.sh reset --workflow to start over, or seed --workflow to add missing sample data.',
    );
  if (!state) {
    state = { seed: empty ? 'empty' : 'reference', seeded: false };
    await save(state);
  }
  if (state.seed === 'reference' && !state.seeded) {
    if (workflow) state.preparation = 'workflow';
    await load(await start(environment, state, 'simulated'), state, state.preparation ?? 'direct');
  }
  if (mode === 'live') print('Live mode: runs use your harness logins and provider accounts, and can cost money.');
  const client = await start(environment, state, mode, live);
  await recordStart(client, state);
  print(`Ready at ${environment.origin} (${mode})`);
  if (environment.password) print('The password is VIBE_DEV_PASSWORD in .env.');
}

async function status(worktree: string) {
  const dashboard = await running(worktree, 'dashboard');
  if (!dashboard) return 'stopped';
  return (await running(worktree, 'runner')) ? dashboard.mode : `${dashboard.mode}, runner stopped`;
}

async function requireRunning() {
  const all = await worktrees(root);
  const environment = await readEnvironment(root, all[0]?.root ?? root);
  const state = await readState(root);
  const dashboard = await running(root, 'dashboard');
  if (!environment || !state || !dashboard)
    throw new DevError('The environment is not running. Start it with scripts/dev.sh up.');
  const client = new DashboardClient(environment);
  await client.signIn();
  return { client, state, dashboard };
}

async function exclusively(action: () => Promise<unknown>) {
  const release = await acquireLocalLock(root).catch(() => {
    throw new DevError('Another development command is running in this worktree. Retry when it finishes.');
  });
  try {
    await action();
  } finally {
    await release();
  }
}

async function logs() {
  const requested = args.filter((arg) => arg !== '-f');
  if (
    args.length - requested.length > 1 ||
    requested.length > 1 ||
    requested.some((arg) => arg !== 'dashboard' && arg !== 'runner')
  )
    throw new DevError('Usage: scripts/dev.sh logs [dashboard|runner] [-f]');
  const services: Service[] =
    requested[0] === 'dashboard' ? ['dashboard'] : requested[0] === 'runner' ? ['runner'] : ['dashboard', 'runner'];
  for (const service of services) {
    if (services.length > 1) print(`== ${service} ==`);
    print(await logTail(root, service, 200));
  }
  if (!args.includes('-f')) return;
  const tail = spawn('tail', ['-q', '-n', '0', '-F', ...services.map((service) => logPath(root, service))], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  for await (const line of createInterface({ input: tail.stdout })) if (line !== IDLE) print(line);
}

async function scenario() {
  const [action, ...rest] = args;
  const usage = 'Usage: scripts/dev.sh scenario list | run <name> [--all] | next [name] | status | history [--json]';
  const flags = rest.filter((arg) => arg.startsWith('-'));
  const names = rest.filter((arg) => !arg.startsWith('-'));
  const allowed = action === 'run' ? ['--all'] : action === 'history' ? ['--json'] : [];
  if (
    flags.some((flag) => !allowed.includes(flag)) ||
    names.length > (action === 'run' || action === 'next' ? 1 : 0) ||
    (action === 'run' && !names.length)
  )
    throw new DevError(usage);
  const change = (act: (session: Parameters<typeof nextStep>[0]) => Promise<boolean>) =>
    exclusively(async () => {
      const { client, state, dashboard } = await requireRunning();
      if (dashboard.mode === 'live')
        throw new DevError('Scenarios use simulated services. Switch with scripts/dev.sh up. Your data stays.');
      if (!state.reviewer) {
        state.reviewer = randomBytes(32).toString('hex');
        await save(state);
      }
      if (!(await act({ client, state, save, print }))) process.exitCode = 1;
    });
  switch (action) {
    case 'list':
      return listScenarios(print);
    case 'run':
      return change((session) => runScenario(session, names[0]!, flags.includes('--all')));
    case 'next':
      return change((session) => nextStep(session, names[0]));
    case 'status': {
      const session = (await running(root, 'dashboard')) ? { ...(await requireRunning()), save, print } : undefined;
      return showStatus(root, session, print);
    }
    case 'history':
      return showHistory(root, flags.includes('--json'), print);
    default:
      throw new DevError(usage);
  }
}

async function main() {
  switch (command) {
    case 'setup':
      options([]);
      return exclusively(async () => {
        const environment = await prepareEnvironment(root, await worktrees(root));
        print(`Set up at ${environment.origin}. Start it with scripts/dev.sh up.`);
      });
    case 'up': {
      const selected = options(['--live', '--empty', '--workflow']);
      return exclusively(() =>
        up(selected.has('--live') ? 'live' : 'simulated', selected.has('--empty'), selected.has('--workflow')),
      );
    }
    case 'down':
      options([]);
      return exclusively(async () => print((await stop()) ? 'Stopped. Data is kept.' : 'Already stopped.'));
    case 'runner':
      return exclusively(async () => {
        const [action] = args;
        if (args.length !== 1 || !['start', 'stop', 'restart'].includes(action ?? ''))
          throw new DevError('Usage: scripts/dev.sh runner stop|start|restart');
        if (action !== 'start') await stopService(root, 'runner');
        if (action !== 'stop') {
          const { client, state } = await requireRunning();
          await startRunner(client, state, save);
        }
        print(action === 'stop' ? 'Runner stopped.' : 'Runner ready.');
      });
    case 'ls': {
      options([]);
      const all = await worktrees(root);
      const rows = await Promise.all(
        all.map(async (worktree) => {
          const environment = await readEnvironment(worktree.root, all[0]?.root ?? root).catch(
            () => 'invalid settings',
          );
          const address =
            environment === undefined ? '-' : typeof environment === 'string' ? environment : environment.origin;
          return [
            worktree.branch,
            environment === undefined ? 'not set up' : await status(worktree.root),
            address,
            worktree.root,
          ];
        }),
      );
      const widths = [0, 1, 2].map((column) => Math.max(...rows.map((row) => row[column]?.length ?? 0)));
      for (const row of rows) print(row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  '));
      return;
    }
    case 'url': {
      options([]);
      const environment = await readEnvironment(root, (await worktrees(root))[0]?.root ?? root);
      if (!environment) throw new DevError('This worktree has no address yet. Run scripts/dev.sh setup.');
      return print(environment.origin);
    }
    case 'logs':
      return logs();
    case 'seed': {
      const workflow = options(['--workflow']).has('--workflow');
      return exclusively(async () => {
        const { client, state, dashboard } = await requireRunning();
        if (dashboard.mode === 'live')
          throw new DevError('Sample data uses simulated services. Switch with scripts/dev.sh up, then seed.');
        if (workflow && !(await running(root, 'runner')))
          throw new DevError('The runner is stopped. Start it with scripts/dev.sh runner start, then seed.');
        if (workflow && disconnected(root, 'simulated'))
          throw new DevError(
            'A scenario has disconnected the runner. Reconnect it with scripts/dev.sh scenario next runner-outage, then seed.',
          );
        await load(client, state, workflow ? 'workflow' : 'direct');
      });
    }
    case 'scenario':
      return scenario();
    case 'state': {
      options([]);
      const { client, state } = await requireRunning();
      if (state.reviewer) client.setCookie('vibe_grading_authority', state.reviewer);
      return print(normalize(await observe(client), state.dataset?.anchor));
    }
    case 'reset': {
      const selected = options(['--empty', '--workflow']);
      const [empty, workflow] = [selected.has('--empty'), selected.has('--workflow')];
      if (empty && workflow)
        throw new DevError('--workflow says how to load sample data, so it cannot be combined with --empty.');
      return exclusively(async () => {
        const wasRunning = await stop();
        await rm(devPaths(root).data, { recursive: true, force: true });
        await save({
          seed: empty ? 'empty' : 'reference',
          seeded: false,
          ...(workflow ? { preparation: 'workflow' as const } : {}),
        });
        if (wasRunning) await up('simulated', empty, workflow);
        else print('Data deleted. The next start returns to the initial state.');
      });
    }
    default:
      throw new DevError(`Unknown command: ${command ?? ''}`);
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof DevError) process.stderr.write(`dev: ${error.message}\n`);
  else
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\nLogs: ${devPaths(root).logs}\n`,
    );
  process.exitCode = 1;
}
