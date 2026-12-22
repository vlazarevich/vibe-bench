import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';

/** Changes to these can affect every check, including the choice of checks itself. */
const everywhere = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  '.node-version',
  'vitest.config.ts',
  'scripts/check.ts',
  'scripts/check-inputs.ts',
  'scripts/affected.ts',
];
/** These name repository files as data, without using them. */
const lists = [...everywhere, 'scripts/check-boundaries.ts', 'tests/checks.test.ts'];
/** Only the container smoke test in CI exercises these. */
const container = (file: string) =>
  file === 'Dockerfile' || file.startsWith('deploy/docker/') || file === 'scripts/smoke-compose.sh';
/** Written for people. Code that names one of these still selects its tests, in case it reads the file. */
const documentation = (file: string) => /^(?:docs\/.*|[^/]+|.*\/NOTICE)\.md$/.test(file);
/** How the runner is packaged. Its own source is covered by the other tests, and by the compiled smoke tests in CI. */
const packaging = [
  'scripts/build-runtime.mjs',
  'scripts/runtime-bootstrap.cjs',
  'scripts/install-runtime.sh',
  'tests/runtime-binary.test.mjs',
];

export type Selection = {
  /** Why everything runs, or null when only the listed tests do. */
  everything: string | null;
  /** Test files, each with the changed files that selected it. */
  tests: Map<string, string[]>;
  browser: Map<string, string[]>;
  build: boolean;
  packaging: boolean;
  notes: string[];
};

/**
 * Files that a file names, in imports or in any other text: tests also start scripts, read fixtures, and
 * copy directories by path. A name that is only mentioned selects more than needed, never less.
 */
export function references(file: string, text: string, files: ReadonlySet<string>) {
  const found = new Set<string>();
  for (const token of new Set(text.match(/[\w@./-]+/g))) {
    const name = token.replace(/^\/+/, '').replace(/[./]+$/, '');
    if (!name) continue;
    for (const path of [posix.join(posix.dirname(file), name), posix.normalize(name)]) {
      // A bare word names a file only when it is the whole name, such as Dockerfile.
      const exact = (/[./]/.test(token) ? ['', '.ts', '.tsx'] : [''])
        .map((suffix) => path + suffix)
        .find((candidate) => files.has(candidate));
      if (exact) found.add(exact);
      else if (name.includes('/')) for (const inside of files) if (inside.startsWith(`${path}/`)) found.add(inside);
    }
  }
  found.delete(file);
  return found;
}

export function select(changed: string[], existing: string[], read: (file: string) => string): Selection {
  // A deleted file still counts, so that whatever names it is selected.
  const files = new Set([...existing, ...changed]);
  const present = new Set(existing);
  const direct = new Map<string, Set<string>>();
  const named = (file: string) => {
    let result = direct.get(file);
    if (!result) {
      const readable =
        present.has(file) &&
        !lists.includes(file) &&
        /(?:\.(?:[cm]?[jt]s|tsx|json|css|html|sh|ya?ml)|Dockerfile)$/.test(file);
      result = readable ? references(file, read(file), files) : new Set<string>();
      direct.set(file, result);
    }
    return result;
  };
  const reach = (...roots: string[]) => {
    const seen = new Set(roots);
    for (const file of seen) for (const next of named(file)) seen.add(next);
    return seen;
  };
  const web = [...files].filter((file) => file.startsWith('apps/web/'));
  const page = new Set([...reach('scripts/local.ts', 'scripts/local-database.ts', ...web), 'playwright.config.ts']);
  const bundles = new Set([...reach('scripts/build-server.mjs'), ...web]);
  const covers = new Map<string, Set<string>>();
  for (const file of existing) {
    if (/^tests\/browser\/.*\.spec\.ts$/.test(file)) covers.set(file, new Set([...page, ...reach(file)]));
    else if (/^tests\/.*\.test\.ts$/.test(file)) covers.set(file, reach(file));
  }

  const selection: Selection = {
    everything: null,
    tests: new Map(),
    browser: new Map(),
    build: false,
    packaging: false,
    notes: [],
  };
  for (const file of changed) {
    if (everywhere.includes(file)) selection.everything ??= `${file} can affect every check`;
    let known = documentation(file);
    for (const [test, covered] of covers) {
      if (!covered.has(file)) continue;
      known = true;
      const target = test.startsWith('tests/browser/') ? selection.browser : selection.tests;
      target.set(test, [...(target.get(test) ?? []), file]);
    }
    if (bundles.has(file)) selection.build = known = true;
    if (packaging.includes(file)) selection.packaging = known = true;
    if (container(file)) {
      known = true;
      selection.notes.push(`${file} is covered by the container smoke test, which runs in CI.`);
    }
    // A deleted test has nothing left to run.
    if (!present.has(file) && /^tests\/.*\.(?:test|spec)\.m?[jt]s$/.test(file)) known = true;
    if (!known) selection.everything ??= `no test is known to cover ${file}`;
  }
  // The browser tests open the built dashboard.
  if (selection.browser.size) selection.build = true;
  if (changed.some((file) => file.startsWith('apps/runner/')) && !selection.packaging)
    selection.notes.push(
      'The compiled runner is tested in CI, or locally with pnpm build:runtime and pnpm test:binary.',
    );
  return selection;
}

const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 50_000_000, stdio: ['ignore', 'pipe', 'pipe'] });
const list = (text: string) => text.split('\0').filter(Boolean);

/** Files that differ from where this branch left `base`, committed or not. */
export function changedFiles(base: string) {
  let start: string;
  try {
    start = git('merge-base', 'HEAD', base).trim();
  } catch {
    return undefined;
  }
  return [
    ...new Set([
      ...list(git('diff', '--name-only', '--no-renames', '-z', start)),
      ...list(git('ls-files', '-z', '--others', '--exclude-standard')),
    ]),
  ].sort();
}

export function selectChanges(base: string) {
  const changed = changedFiles(base);
  const read = (file: string) => readFileSync(resolve(file), 'utf8');
  const deleted = new Set(list(git('ls-files', '-z', '--deleted')));
  const existing = [...new Set(list(git('ls-files', '-z', '--cached', '--others', '--exclude-standard')))].filter(
    (file) => !deleted.has(file),
  );
  const selection = select(changed ?? [], existing, read);
  if (!changed) selection.everything = `the changes are unknown, because Git cannot compare with ${base}`;
  return { changed: changed ?? [], selection };
}
