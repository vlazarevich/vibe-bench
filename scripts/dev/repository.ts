/** Builds the repository that the reference dataset's coding, document, and browser tasks work on. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DATASET_VERSION, manifest, SAMPLE_REPOSITORY } from './dataset.ts';
import { devPaths } from './environment.ts';
import { png } from './simulator.ts';

export const repositoryFiles: Record<string, string | Buffer> = {
  'README.md': '# Field notes\n\nA small notebook for walks along the coast. The data is fictional.\n',
  'package.json': '{ "name": "field-notes", "private": true, "type": "module" }\n',
  'vibe-bench.json': `${JSON.stringify(manifest, null, 2)}\n`,
  'src/slug.js': `/** Turns a note title into a file name. */\nexport function slug(title) {\n  return title.toLowerCase().replace(/[^a-z0-9]/g, '-');\n}\n`,
  'src/tags.js': `/** Lists the distinct #tags in a note, in order of appearance. */\nexport function tags(_note) {\n  throw new Error('Not implemented');\n}\n`,
  'test/slug-plain.js': `import assert from 'node:assert';\nimport { slug } from '../src/slug.js';\nassert.equal(slug('Low tide, north pier'), 'low-tide-north-pier');\n`,
  'test/slug-accents.js': `import assert from 'node:assert';\nimport { slug } from '../src/slug.js';\nassert.equal(slug('Café près du quai'), 'cafe-pres-du-quai');\n`,
  'test/tags-find.js': `import assert from 'node:assert';\nimport { tags } from '../src/tags.js';\nassert.deepEqual(tags('Saw a #Heron near the #pier-2'), ['heron', 'pier-2']);\n`,
  'test/tags-distinct.js': `import assert from 'node:assert';\nimport { tags } from '../src/tags.js';\nassert.deepEqual(tags('#wind then #rain then #wind'), ['wind', 'rain']);\n`,
  'notes/meeting.txt':
    'Tuesday call, everyone except Lena\n- pier walk moves to 14 May, not the 12th!!\n- Omar buys the second tide clock (max 40)\n- someone should ask about the gate... Omar did, it opens at 7\n- next call 21 May\n',
  'images/harbour.png': png(createHash('sha256').update('harbour').digest()),
  'site/index.html': `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Field notes</title>
<style>body{font:18px/1.6 system-ui;margin:0;background:#eef4f3;color:#17302e}main{max-width:40rem;margin:12vh auto;padding:2.5rem;background:#fff;border-radius:14px}button{font:inherit;padding:.6rem 1.4rem;border:0;border-radius:8px;color:#fff;background:#1f6f66}</style>
<main><h1>Field notes</h1><p>Entries today: <strong id="count">0</strong></p><button id="add">Add entry</button><ul id="list"></ul></main>
<script>
  document.querySelector('#add').onclick = () => {
    const list = document.querySelector('#list');
    const item = document.createElement('li');
    item.textContent = 'Low tide, north pier';
    list.append(item);
    document.querySelector('#count').textContent = list.children.length;
  };
</script>
</html>
`,
};

const location = (root: string) => join(devPaths(root).data, 'repositories', `field-notes-${DATASET_VERSION}.git`);
/** Git settings that make the sample address resolve to the local copy, added to any the caller already has. */
export function repositoryAddress(root: string, inherited: NodeJS.ProcessEnv = {}): Record<string, string> {
  const count = Number(inherited.GIT_CONFIG_COUNT ?? 0) || 0;
  return {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: `url.${pathToFileURL(location(root)).href}.insteadOf`,
    [`GIT_CONFIG_VALUE_${count}`]: SAMPLE_REPOSITORY,
  };
}

/** The same files, author, and dates give the same commit in every environment. */
export async function buildRepository(root: string) {
  const target = location(root);
  if (await stat(target).catch(() => undefined)) return target;
  await mkdir(dirname(target), { recursive: true });
  const work = await mkdtemp(join(dirname(target), 'build-'));
  try {
    const source = join(work, 'source');
    for (const [path, content] of Object.entries(repositoryFiles)) {
      await mkdir(dirname(join(source, path)), { recursive: true });
      await writeFile(join(source, path), content);
    }
    const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', args, { cwd, env: gitEnvironment() });
    await git(source, 'init', '-q', '-b', 'main');
    await git(source, 'add', '.');
    await git(source, 'commit', '-q', '-m', 'Start the notebook');
    await git(work, 'clone', '-q', '--bare', source, 'bare');
    await rename(join(work, 'bare'), target);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return target;
}
/** Ignores the user's Git settings, which could change commits and patches. */
export function gitEnvironment(): NodeJS.ProcessEnv {
  const date = '2026-01-05T09:00:00Z';
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Field notes',
    GIT_AUTHOR_EMAIL: 'notes@samples.example',
    GIT_COMMITTER_NAME: 'Field notes',
    GIT_COMMITTER_EMAIL: 'notes@samples.example',
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
}
