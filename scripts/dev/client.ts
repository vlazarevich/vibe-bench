import { mkdir, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { dirname } from 'node:path';
import type { z } from 'zod';
import { SessionStatus } from '../../packages/contracts/src/access.ts';
import { devPaths, DevError, readOptional, type Environment } from './environment.ts';

type Response = { status: number; body: string; cookie: string | undefined };

/** Calls the dashboard on its loopback port under its public origin, so tooling does not depend on the proxy. */
export class DashboardClient {
  #cookies = new Map<string, string>();
  constructor(readonly environment: Environment) {}

  async #send(method: string, path: string, body?: unknown): Promise<Response> {
    const { origin, port } = this.environment;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          timeout: 15_000,
          headers: {
            host: new URL(origin).host,
            origin,
            cookie: [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; '),
            ...(payload === undefined
              ? {}
              : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
          },
        },
        (incoming) => {
          let text = '';
          incoming.setEncoding('utf8');
          incoming.on('data', (chunk: string) => (text += chunk));
          incoming.once('error', reject);
          incoming.once('end', () => {
            for (const line of incoming.headers['set-cookie'] ?? []) {
              const [name, value] = (line.split(';')[0] ?? '').split('=');
              if (name && value) this.#cookies.set(name, value);
            }
            resolve({ status: incoming.statusCode ?? 0, body: text, cookie: this.#cookies.get('vibe_session') });
          });
        },
      );
      outgoing.once('timeout', () => outgoing.destroy(new Error('Dashboard request timed out')));
      outgoing.once('error', reject);
      outgoing.end(payload);
    });
  }

  async healthy() {
    return this.#send('GET', '/api/health').then(
      (response) => response.status === 200,
      () => false,
    );
  }

  /** Reuses the saved session: every login counts towards the dashboard's login limit. */
  async signIn() {
    const { password, root } = this.environment;
    if (!password) return;
    const path = devPaths(root).session;
    const saved = (await readOptional(path))?.trim();
    if (saved) {
      this.#cookies.set('vibe_session', saved);
      const status = await this.#send('GET', '/api/access/session');
      if (status.status === 200 && SessionStatus.parse(JSON.parse(status.body)).authenticated) return;
      this.#cookies.delete('vibe_session');
    }
    const login = await this.#send('POST', '/api/access/login', { password });
    if (login.status === 429) throw new DevError('The dashboard is limiting logins. Try again in 15 minutes.');
    if (login.status !== 200 || !login.cookie) throw new DevError(`Dashboard login failed with HTTP ${login.status}.`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, login.cookie, { mode: 0o600 });
  }

  setCookie(name: string, value: string) {
    this.#cookies.set(name, value);
  }
  async attempt(method: 'GET' | 'POST', path: string, body?: unknown) {
    return this.#send(method, path, body);
  }
  async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    return this.#checked('GET', path, schema);
  }
  async post<T>(path: string, schema: z.ZodType<T>, body: unknown): Promise<T> {
    return this.#checked('POST', path, schema, body);
  }
  async #checked<T>(method: 'GET' | 'POST', path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const response = await this.#send(method, path, body);
    if (response.status !== 200)
      throw new DevError(`${method} ${path} failed with HTTP ${response.status}: ${response.body.slice(0, 300)}`);
    return schema.parse(JSON.parse(response.body));
  }
}
