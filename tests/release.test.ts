import { afterAll, beforeAll, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildInfo } from '../scripts/build-info.ts';
import { assembleRelease, checkRelease, releaseCompose, releaseFiles, verifyRelease } from '../scripts/release.ts';

const digest = `sha256:${'a'.repeat(64)}`;
const commit = 'b'.repeat(40);
let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vibe-release-test-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

test('the build names the version in package.json and the commit it was built from', async () => {
  const checkout = join(root, 'checkout');
  await mkdir(checkout);
  await writeFile(join(checkout, 'package.json'), '{"version":"1.2.3"}');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd: checkout,
        encoding: 'utf8',
      },
    ).trim();
  expect(buildInfo({}, checkout)).toEqual({ version: '1.2.3', commit: null });
  expect(buildInfo({ VIBE_COMMIT: ` ${commit} ` }, checkout)).toEqual({ version: '1.2.3', commit });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'start');
  const head = git('rev-parse', 'HEAD');
  expect(buildInfo({ VIBE_COMMIT: '' }, checkout).commit).toBe(head);
  // Only Vercel's own build may use its variable.
  expect(buildInfo({ VERCEL_GIT_COMMIT_SHA: commit }, checkout).commit).toBe(head);
  expect(buildInfo({ VERCEL: '1', VERCEL_GIT_COMMIT_SHA: commit }, checkout).commit).toBe(commit);
  await appendFile(join(checkout, 'package.json'), '\n');
  expect(buildInfo({}, checkout).commit).toBe(`${head}-modified`);
  // Sources unpacked inside another repository have no known commit.
  await mkdir(join(checkout, 'unpacked'));
  await writeFile(join(checkout, 'unpacked/package.json'), '{"version":"1.2.3"}');
  expect(buildInfo({}, join(checkout, 'unpacked')).commit).toBeNull();
  expect(() => buildInfo({ VIBE_COMMIT: 'main' }, checkout)).toThrow();
  await writeFile(join(checkout, 'package.json'), '{"version":"v1.2"}');
  expect(() => buildInfo({}, checkout)).toThrow();
});

test('a release needs a tag that matches package.json and finished notes', async () => {
  const checkout = join(root, 'notes');
  const notes = join(checkout, 'docs/release-notes/1.2.3.md');
  await mkdir(join(checkout, 'docs/release-notes'), { recursive: true });
  await writeFile(join(checkout, 'package.json'), '{"version":"1.2.3"}');
  await expect(checkRelease('v1.2.4', checkout)).rejects.toThrow('does not match version 1.2.3');
  await expect(checkRelease('v1.2.3', checkout)).rejects.toThrow('Write the release notes');
  await writeFile(notes, '## Changes\n\n- Faster grading (#12)\n\n## Before you upgrade\n\n');
  await expect(checkRelease('v1.2.3', checkout)).rejects.toThrow('Before you upgrade');
  await writeFile(notes, '## Changes\n\n- Faster grading\n\n## Before you upgrade\n\nNo action is needed.\n');
  await expect(checkRelease('v1.2.3', checkout)).rejects.toThrow('link the included issues');
  await writeFile(notes, '## Changes\n\n- Faster grading (#12)\n\n## Before you upgrade\n\nNo action is needed.\n');
  await expect(checkRelease('v1.2.3', checkout)).resolves.toContain('Faster grading');
});

test('the release compose file runs the tested image by digest and cannot build another', async () => {
  const source = await readFile('deploy/docker/compose.yml', 'utf8');
  const compose = releaseCompose(source, `ghcr.io/example/fork@${digest}`, 'v1.2.3');
  expect(compose).toContain(
    `image: \${VIBE_IMAGE:-ghcr.io/example/fork}:\${VIBE_VERSION:-v1.2.3@${digest}}\n    restart:`,
  );
  expect(compose).not.toMatch(/build:|VIBE_COMMIT|latest/);
  expect(() => releaseCompose(source, 'ghcr.io/example/fork:v1.2.3', 'v1.2.3')).toThrow('by digest');
  expect(() =>
    releaseCompose(source.replace(/(postgres:[\d.]+)@\S+/, '$1'), `ghcr.io/e/f@${digest}`, 'v1.2.3'),
  ).toThrow('pinned by digest');
});

test('verification rejects changed, missing, and unexpected files before running anything', async () => {
  const [runtime, dashboard, output] = ['runtime', 'dashboard', 'release'].map((name) => join(root, name));
  if (!runtime || !dashboard || !output) throw new Error('Missing directories');
  const names = releaseFiles('v1.2.3');
  await mkdir(runtime);
  await mkdir(dashboard);
  for (const name of names.slice(0, 2)) await writeFile(join(runtime, name), name);
  await expect(
    assembleRelease({ image: `ghcr.io/e/f@${digest}`, tag: 'v1.2.3', runtime, dashboard, output }),
  ).rejects.toThrow('ENOENT');
  for (const name of names.slice(2, 4)) await writeFile(join(dashboard, name), name);
  await assembleRelease({ image: `ghcr.io/e/f@${digest}`, tag: 'v1.2.3', runtime, dashboard, output });
  expect((await readdir(output)).sort()).toEqual([...names, 'SHA256SUMS'].sort());
  execFileSync('sha256sum', ['--check', '--quiet', 'SHA256SUMS'], { cwd: output });
  const verify = () => verifyRelease({ tag: 'v1.2.3', commit, directory: output });
  await writeFile(join(output, 'notes.txt'), '');
  await expect(verify()).rejects.toThrow('missing or unexpected files');
  await rm(join(output, 'notes.txt'));
  await appendFile(join(output, 'Caddyfile'), '# changed');
  await expect(verify()).rejects.toThrow('checksums do not match');
  await expect(verifyRelease({ tag: 'v1.2.4', commit, directory: output })).rejects.toThrow('missing or unexpected');
});
