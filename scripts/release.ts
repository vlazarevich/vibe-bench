/** Checks, assembles, and verifies the files of a release. docs/releases.md describes the procedure. */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { BuildInfo, ReleaseVersion } from '../packages/contracts/src/build.ts';
import { buildInfo } from './build-info.ts';
import { unusedPort } from './local-database.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const Image = z.string().regex(/^[a-z0-9.:-]+(?:\/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}$/, 'Name the image by digest');

export const releaseFiles = (tag: string) => [
  `vibe-runner-${tag}-linux-x64.tar.gz`,
  'install-runtime.sh',
  `vibe-bench-dashboard-${tag}-linux-x64.tar.gz`,
  'install-dashboard.sh',
  'compose.yml',
  'Caddyfile',
  'compose.env.example',
];
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

/** The tag must name the version in package.json, and that version needs finished release notes. */
export async function checkRelease(tag: string, directory = root) {
  const { version } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  ReleaseVersion.parse(version);
  if (tag !== `v${version}`) throw new Error(`Tag ${tag} does not match version ${version} in package.json`);
  const path = `docs/release-notes/${version}.md`;
  const notes = await readFile(join(directory, path), 'utf8').catch(() => {
    throw new Error(`Write the release notes in ${path} first`);
  });
  for (const heading of ['Changes', 'Before you upgrade']) {
    const section = notes.split(/^## /m).find((part) => part.startsWith(`${heading}\n`));
    if (!section?.slice(heading.length).trim()) throw new Error(`${path} needs text under "## ${heading}"`);
  }
  if (!/(?:#|\/issues\/)\d+/.test(notes)) throw new Error(`${path} must link the included issues`);
  return notes;
}

/** The compose file of a release runs exactly the image that was tested, and has no source to build from. */
export function releaseCompose(source: string, image: string, tag: string) {
  const [name, digest] = Image.parse(image).split('@');
  const compose = source
    .replace(
      /\$\{VIBE_IMAGE:-[^}]+\}:\$\{VIBE_VERSION:-latest\}/,
      `\${VIBE_IMAGE:-${name}}:\${VIBE_VERSION:-${tag}@${digest}}`,
    )
    .replace(/^ {4}build:\n(?: {6,}.*\n)+/m, '');
  checkCompose(compose, `${tag}@${digest}`);
  return compose;
}

function checkCompose(compose: string, version = '') {
  const images = [...compose.matchAll(/^ *image: (.+)$/gm)].map((match) => match[1] ?? '');
  if (!images.length || images.some((image) => !/@sha256:[0-9a-f]{64}\}?$/.test(image)))
    throw new Error('Every image in the release compose file must be pinned by digest');
  if (!compose.includes(`:\${VIBE_VERSION:-${version}`) || /^ *build:/m.test(compose))
    throw new Error('The release compose file must run its published dashboard image');
}

/** Collects the built archives, installers, and compose files with one checksum file. */
export async function assembleRelease({
  image,
  tag,
  runtime = join(root, 'dist/runtime'),
  dashboard = join(root, 'dist/dashboard'),
  output = join(root, 'dist/release'),
}: {
  image: string;
  tag: string;
  runtime?: string;
  dashboard?: string;
  output?: string;
}) {
  const compose = releaseCompose(await readFile(join(root, 'deploy/docker/compose.yml'), 'utf8'), image, tag);
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const [runner = '', runnerInstaller = '', server = '', serverInstaller = ''] = releaseFiles(tag);
  for (const name of [runner, runnerInstaller]) await copyFile(join(runtime, name), join(output, name));
  for (const name of [server, serverInstaller]) await copyFile(join(dashboard, name), join(output, name));
  await writeFile(join(output, 'compose.yml'), compose);
  await copyFile(join(root, 'deploy/docker/Caddyfile'), join(output, 'Caddyfile'));
  await copyFile(join(root, 'deploy/docker/.env.example'), join(output, 'compose.env.example'));
  const sums = [];
  for (const name of releaseFiles(tag)) sums.push(`${sha256(await readFile(join(output, name)))}  ${name}\n`);
  await writeFile(join(output, 'SHA256SUMS'), sums.join(''));
  return output;
}

/** Runs what a user would download: checksums, the runner, the dashboard, and pairing one with the other. */
export async function verifyRelease({
  tag,
  commit,
  directory = join(root, 'dist/release'),
}: {
  tag: string;
  commit: string | null;
  directory?: string;
}) {
  const names = releaseFiles(tag);
  if (JSON.stringify((await readdir(directory)).sort()) !== JSON.stringify([...names, 'SHA256SUMS'].sort()))
    throw new Error('The release has missing or unexpected files');
  let sums = '';
  for (const name of names) sums += `${sha256(await readFile(join(directory, name)))}  ${name}\n`;
  if ((await readFile(join(directory, 'SHA256SUMS'), 'utf8')) !== sums)
    throw new Error('Release checksums do not match');
  checkCompose(await readFile(join(directory, 'compose.yml'), 'utf8'), `${tag}@sha256:`);

  const temporary = await mkdtemp(join(tmpdir(), 'vibe-release-'));
  try {
    const [runnerArchive = '', , dashboardArchive = ''] = names;
    for (const name of [runnerArchive, dashboardArchive])
      execFileSync('tar', ['-xzf', join(directory, name), '-C', temporary]);
    const runner = (...args: string[]) =>
      execFileSync(join(temporary, 'vibe-runner'), ['--state-dir', join(temporary, 'runner'), ...args], {
        cwd: temporary,
        // No harness is needed to pair, and none of the machine's own should be probed.
        env: { HOME: temporary, PATH: join(temporary, 'no-tools') },
        encoding: 'utf8',
      }).trim();
    if (runner('--version') !== tag) throw new Error('The runner reports another version');

    const port = await unusedPort();
    const child = spawn(process.execPath, ['dist/server/serve.mjs'], {
      cwd: join(temporary, 'vibe-bench-dashboard'),
      env: { PATH: process.env.PATH, VIBE_PORT: String(port), VIBE_LOCAL_ROOT: join(temporary, 'state') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<number | null>((done) => child.once('exit', done));
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk));
    const origin = `http://127.0.0.1:${port}`;
    try {
      const deadline = Date.now() + 120_000;
      while (
        !(await fetch(`${origin}/api/health`).then(
          (response) => response.ok,
          () => false,
        ))
      ) {
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`The dashboard did not start: ${output}`);
        await setTimeout(200);
      }
      const running = BuildInfo.parse(await (await fetch(`${origin}/api/version`)).json());
      if (`v${running.version}` !== tag || running.commit !== commit)
        throw new Error(`The dashboard reports ${JSON.stringify(running)}`);
      if (!(await (await fetch(origin)).text()).includes('<script')) throw new Error('The dashboard has no web app');
      const enrollment = await fetch(`${origin}/api/runtime-enrollments`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ target: { kind: 'new' } }),
      });
      const { command } = z.object({ command: z.string() }).parse(await enrollment.json());
      if (!runner('pair', command.split(' ')[2] ?? '').startsWith('Paired runtime'))
        throw new Error('The runner could not pair with the dashboard');
    } finally {
      child.kill('SIGTERM');
      if ((await exited) !== 0) process.stderr.write(`The dashboard did not stop cleanly: ${output}\n`);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

const usage = `Usage: pnpm release check <tag>         Check the tag against package.json and the release notes.
       pnpm release notes <tag> --image <name@sha256:...>
                                        Print the release notes with the source and image they describe.
       pnpm release assemble --image <name@sha256:...>
                                        Collect dist/runtime and dist/dashboard into dist/release.
       pnpm release verify              Run the files in dist/release.
`;
async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { image: { type: 'string' } } });
  const [command, argument = ''] = positionals;
  const build = buildInfo();
  const tag = `v${build.version}`;
  if (command === 'check') await checkRelease(argument);
  else if (command === 'notes') {
    const notes = await checkRelease(argument);
    process.stdout.write(
      `${notes.trim()}\n\n## Source\n\nBuilt from commit ${build.commit}. Container image: \`${Image.parse(values.image)}\`.\n`,
    );
  } else if (command === 'assemble')
    process.stdout.write(`Assembled ${await assembleRelease({ image: Image.parse(values.image), tag })}\n`);
  else if (command === 'verify') {
    await verifyRelease({ tag, commit: build.commit });
    process.stdout.write(`Verified ${tag} from commit ${build.commit}\n`);
  } else {
    process.stderr.write(usage);
    process.exitCode = 2;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
