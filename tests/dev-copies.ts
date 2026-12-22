import { execFile } from 'node:child_process';
import { cp, mkdir, stat, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { portAvailable } from '../scripts/dev/environment.ts';

const exec = promisify(execFile);

/** Copies this checkout, including uncommitted files, adds worktrees, and returns a base with three free ports after it. */
export async function copyRepository(primary: string, worktrees: Record<string, string>) {
  const { stdout } = await exec('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  for (const file of stdout.split('\0').filter(Boolean)) {
    if (!(await stat(file).catch(() => undefined))) continue;
    await mkdir(dirname(join(primary, file)), { recursive: true });
    await cp(file, join(primary, file));
  }
  const git = (...args: string[]) =>
    exec(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: primary },
    );
  await git('init', '-q', '-b', 'main');
  await git('add', '.');
  await git('commit', '-qm', 'Copy');
  for (const [branch, path] of Object.entries(worktrees)) await git('worktree', 'add', '-q', '-b', branch, path);
  for (const root of [primary, ...Object.values(worktrees)])
    await symlink(resolve('node_modules'), join(root, 'node_modules'));
  let portBase = 0;
  do portBase = 20_000 + Math.floor(Math.random() * 10_000);
  while (!(await Promise.all([1, 2, 3].map((slot) => portAvailable(portBase + slot)))).every(Boolean));
  return portBase;
}
