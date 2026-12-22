import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';
import { references, select } from '../scripts/affected.ts';
import { digestEnvironment, matching, type CheckRecord } from '../scripts/check-inputs.ts';

const existing = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .split('\n')
  .filter((file) => file && ts.sys.fileExists(file));
const files = new Set(existing);
const read = (file: string) => readFileSync(file, 'utf8');
const choose = (...changed: string[]) => select(changed, existing, read);
const names = (selected: Map<string, string[]>) =>
  [...selected.keys()].map((file) => file.replace(/^tests\/(?:browser\/)?|\.(?:test|spec)\.ts$/g, ''));

test('every import between repository files is known to the selection', () => {
  const options = {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    allowJs: true,
  };
  const missing: string[] = [];
  let imports = 0;
  for (const file of existing.filter((name) => /\.(?:[cm]?[jt]s|tsx)$/.test(name))) {
    const known = references(file, read(file), files);
    for (const { fileName } of ts.preProcessFile(read(file), true, true).importedFiles) {
      const resolved = ts.resolveModuleName(fileName, ts.sys.resolvePath(file), options, ts.sys).resolvedModule;
      const target = resolved && relative(process.cwd(), resolved.resolvedFileName);
      if (!target || !files.has(target)) continue;
      imports++;
      if (!known.has(target)) missing.push(`${file} -> ${target}`);
    }
  }
  expect(imports).toBeGreaterThan(300);
  expect(missing).toEqual([]);
});

test('a change selects the tests that reach it, including through started processes and copied files', () => {
  const page = choose('apps/web/src/results.tsx');
  expect(page).toMatchObject({ everything: null, build: true, packaging: false });
  expect(names(page.browser)).toHaveLength(8);
  expect(names(page.tests)).not.toContain('dev-scenarios');

  const runner = choose('apps/runner/src/materials.ts');
  expect(names(runner.tests)).toEqual(
    expect.arrayContaining(['configured-runtime', 'configured-loop', 'runner-cli', 'dev-scenarios', 'dev-environment']),
  );
  expect(names(runner.tests)).not.toContain('production-server');
  expect(runner.everything).toBeNull();

  // Shared by the dashboard, the runner, and the pages.
  const shared = choose('packages/contracts/src/configured-runs.ts');
  expect(names(shared.tests)).toEqual(
    expect.arrayContaining(['configured-runs', 'configured-runtime', 'dev-scenarios', 'vercel', 'production-server']),
  );
  expect(names(shared.browser)).toHaveLength(8);

  // Named by path only.
  expect(names(choose('db/migrations/006-access.sql').tests)).toEqual(
    expect.arrayContaining(['access', 'dev-scenarios', 'vercel']),
  );
  expect(names(choose('scripts/database-worker.ts').tests)).toContain('database-lifecycle');
  expect(names(choose('scripts/install-dashboard.sh').tests)).toContain('dashboard-release');
  expect(names(choose('tests/fixtures/databases/008.sql').tests)).toEqual(['database-upgrade']);
  expect(names(choose('Dockerfile').tests)).toEqual(['toolchain']);
  expect(names(choose('tests/fixtures/process-tree.mjs').tests)).toEqual(['processes']);
  expect(names(choose('scripts/dev/scenarios.ts').tests)).toEqual(
    expect.arrayContaining(['dev-scenarios', 'dev-environment']),
  );

  const own = choose('tests/browser/results.spec.ts');
  expect([names(own.tests), names(own.browser), own.everything]).toEqual([[], ['results'], null]);
});

test('everything runs when a change is global or nothing is known to cover it', () => {
  for (const file of ['package.json', 'pnpm-lock.yaml', 'scripts/affected.ts'])
    expect(choose(file).everything).toContain(file);
  expect(choose('scripts/unheard-of.py').everything).toBe('no test is known to cover scripts/unheard-of.py');
  expect(choose('docs/architecture.md', 'scripts/unheard-of.py').everything).not.toBeNull();
  // A deleted file selects whatever still names it.
  const without = existing.filter((file) => file !== 'apps/runner/src/spool.ts');
  expect(names(select(['apps/runner/src/spool.ts'], without, read).tests)).toContain('spool');
});

test('documentation that no code names selects nothing, and parts that only CI covers are named', () => {
  expect(choose('docs/architecture.md')).toMatchObject({ everything: null, build: false, packaging: false, notes: [] });
  // Markdown can also be test data, including when it is new or deleted.
  const reads = (file: string) => (file === 'tests/spool.test.ts' ? "read('tests/fixtures/task.md')" : read(file));
  const task = 'tests/fixtures/task.md';
  for (const present of [existing, [...existing, task]])
    expect(names(select([task], present, reads).tests)).toEqual(['spool']);
  expect(choose(task).everything).toContain(task);
  const image = choose('scripts/smoke-compose.sh');
  expect(image.everything).toBeNull();
  expect(image.notes.join()).toContain('container smoke test');
  expect(choose('scripts/build-runtime.mjs')).toMatchObject({ everything: null, packaging: true });
  expect(choose('apps/runner/src/materials.ts').notes.join()).toContain('compiled runner');
});

test('variables that can change a result change the environment', () => {
  const shell = { PATH: '/bin', SHLVL: '1', npm_lifecycle_event: 'check' };
  expect(digestEnvironment({ SHLVL: '2', npm_lifecycle_event: 'check:fast', PATH: '/bin' })).toBe(
    digestEnvironment(shell),
  );
  for (const other of [{ CI: '1' }, { PATH: '/other' }, { TZ: 'UTC' }])
    expect(digestEnvironment({ ...shell, ...other })).not.toBe(digestEnvironment(shell));
});

test('an earlier result is reused only for the same inputs, environment, and tests', () => {
  const record = (change: Partial<CheckRecord>, step: Partial<CheckRecord['steps'][number]> = {}): CheckRecord => ({
    command: 'all',
    startedAt: '2026-01-01T00:00:00.000Z',
    revision: 'a',
    uncommitted: false,
    inputs: 'same',
    stable: true,
    environment: 'here',
    result: 'passed',
    seconds: 1,
    ...change,
    steps: [{ name: 'tests', files: null, result: 'passed', seconds: 1, ...step }],
  });
  const wanted = { inputs: 'same', environment: 'here', name: 'tests', files: null };
  expect(matching([record({})], wanted)).toBe('2026-01-01T00:00:00.000Z');
  // Another step's failure says nothing about this one.
  expect(matching([record({ result: 'failed' })], wanted)).toBeDefined();
  for (const other of [
    record({ inputs: 'other' }),
    record({ environment: 'elsewhere' }),
    record({ stable: false }),
    record({}, { name: 'types' }),
    record({}, { result: 'skipped' }),
    record({}, { files: ['a'] }),
  ])
    expect(matching([other], wanted)).toBeUndefined();
  // A later failure is not hidden by an earlier pass.
  expect(matching([record({}), record({}, { result: 'failed' })], wanted)).toBeUndefined();
  expect(matching([record({}, { files: ['a', 'b'] })], { ...wanted, files: ['a'] })).toBeDefined();
  expect(matching([record({}, { files: ['a'] })], { ...wanted, files: ['a', 'b'] })).toBeUndefined();
});
