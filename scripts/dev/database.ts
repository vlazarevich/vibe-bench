import { join } from 'node:path';
import pg from 'pg';
import { localDatabaseUrl } from '../local-database.ts';
import { devPaths, DevError, readOptional } from './environment.ts';

/**
 * Opens this worktree's embedded database. The address comes only from the running server's own
 * files under `.local/dev`, so no setting can point development data at another database.
 */
export async function withDatabase<T>(root: string, action: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const directory = join(devPaths(root).dashboard, 'postgres');
  const lines = (await readOptional(join(directory, 'postmaster.pid')))?.split('\n');
  const port = Number(lines?.[3]);
  if (!port || lines?.[1] !== directory)
    throw new DevError('The environment is not running. Start it with scripts/dev.sh up.');
  const pool = new pg.Pool({ connectionString: localDatabaseUrl(port), max: 2 });
  try {
    return await action(pool);
  } finally {
    await pool.end();
  }
}

/**
 * Runs application operations as one transaction. Each keeps its own BEGIN and COMMIT, which become
 * savepoints, so others see all of the work or none of it.
 */
export async function atomically<T>(pool: pg.Pool, action: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const nested: Record<string, string> = {
    BEGIN: 'SAVEPOINT operation',
    COMMIT: 'RELEASE SAVEPOINT operation',
    ROLLBACK: 'ROLLBACK TO SAVEPOINT operation',
  };
  const query = (text: string, values?: unknown[]) => client.query(nested[text] ?? text, values);
  // The operations use nothing else of the pool.
  const inner = { query, connect: async () => ({ query, release() {} }) } as unknown as pg.Pool;
  try {
    await client.query('BEGIN');
    const result = await action(inner);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Gives finished records their place in the past. The application dates everything when it happens
 * and its triggers forbid later changes, so this is the one place that steps around them.
 */
export async function redate(pool: pg.Pool, statements: [text: string, values: unknown[]][]) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL session_replication_role = 'replica'");
    for (const [text, values] of statements) await client.query(text, values);
    // Inside a larger transaction the setting would otherwise outlast this one.
    await client.query("SET LOCAL session_replication_role = 'origin'");
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
