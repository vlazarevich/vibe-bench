import { expect, test } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';

test('development, CI, and image builds use the Node version in .node-version', async () => {
  const pinned = (await readFile('.node-version', 'utf8')).trim();
  expect(pinned).toMatch(/^24\.\d+\.\d+$/);
  expect(/^ARG NODE_VERSION=(.+)$/m.exec(await readFile('Dockerfile', 'utf8'))?.[1]).toBe(pinned);
  for (const name of await readdir('.github/workflows')) {
    const workflow = await readFile(`.github/workflows/${name}`, 'utf8');
    expect(workflow, name).not.toMatch(/node-version:/);
    expect(workflow.match(/node-version-file: \.node-version/g)?.length ?? 0, name).toBe(
      workflow.match(/actions\/setup-node@/g)?.length ?? 0,
    );
  }
});
