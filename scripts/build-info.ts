import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildInfo } from '../packages/contracts/src/build.ts';

declare const __VIBE_BUILD__: string | undefined;

/**
 * The version in package.json and the commit of this checkout. Builds without Git history, such as a container
 * build, name the commit in VIBE_COMMIT; Vercel supplies its own variable.
 */
export function buildInfo(
  env: NodeJS.ProcessEnv = process.env,
  root = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
): BuildInfo {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const commit =
    env.VIBE_COMMIT?.trim() || (env.VERCEL === '1' && env.VERCEL_GIT_COMMIT_SHA?.trim()) || checkedOutCommit(root);
  return BuildInfo.parse({ version, commit });
}

/** Constants that make a bundle report the build it came from. */
export const buildDefinitions = (build: BuildInfo) => ({
  __VIBE_BUNDLED__: 'true',
  __VIBE_BUILD__: JSON.stringify(JSON.stringify(build)),
});

/** A bundle reports its own build. A dashboard run from source reports the checkout as it was at startup. */
export const runningBuild = () =>
  typeof __VIBE_BUILD__ === 'string' ? BuildInfo.parse(JSON.parse(__VIBE_BUILD__)) : buildInfo();

function checkedOutCommit(root: string) {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    // Sources unpacked inside another repository must not report that repository's commit.
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(root)) return null;
    return git('rev-parse', 'HEAD') + (git('status', '--porcelain') ? '-modified' : '');
  } catch {
    return null;
  }
}
