import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

declare const __VIBE_BUNDLED__: boolean | undefined;
const bundled = typeof __VIBE_BUNDLED__ === 'boolean' && __VIBE_BUNDLED__;

/** Embedded PostgreSQL accepts loopback connections only. */
export const localDatabaseUrl = (port: number) => `postgres://vibe:local-only@127.0.0.1:${port}/postgres`;

export async function unusedPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No local TCP port available');
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

export async function startDatabase(directory: string) {
  const port = await unusedPort();
  const args = bundled
    ? [fileURLToPath(new URL('./database-worker.mjs', import.meta.url)), directory, String(port)]
    : ['--import', 'tsx', fileURLToPath(new URL('./database-worker.ts', import.meta.url)), directory, String(port)];
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let diagnostics = '';
  child.stderr.on('data', (chunk) => {
    diagnostics = (diagnostics + String(chunk)).slice(-8000);
  });
  child.stdin.on('error', (error) => {
    diagnostics = (diagnostics + String(error)).slice(-8000);
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('close', resolve);
    child.once('error', () => resolve(null));
  });
  const terminate = () => {
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      }
    }
  };
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise<string>((resolve, reject) => {
    lines.once('line', (line) => {
      try {
        resolve(
          z
            .object({ kind: z.literal('ready'), url: z.url() })
            .strict()
            .parse(JSON.parse(line)).url,
        );
      } catch (error) {
        reject(error);
      }
    });
    child.once('error', reject);
    void exited.then((code) =>
      reject(new Error(`PostgreSQL worker exited before readiness (${code}): ${diagnostics}`)),
    );
  });
  const startupDeadline = setTimeout(terminate, 90_000);
  let url: string;
  try {
    url = await ready;
  } catch (error) {
    terminate();
    await exited;
    throw error;
  } finally {
    clearTimeout(startupDeadline);
    lines.close();
  }
  let stopping: Promise<void> | undefined;
  return {
    url,
    stop: () =>
      (stopping ??= (async () => {
        child.stdin.end('stop\n');
        const deadline = setTimeout(terminate, 40_000);
        try {
          const code = await exited;
          if (code !== 0) throw new Error(`PostgreSQL shutdown failed (${code}): ${diagnostics}`);
        } finally {
          clearTimeout(deadline);
        }
      })()),
  };
}
