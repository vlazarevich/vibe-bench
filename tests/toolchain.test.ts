import { expect, test } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';

test('development, CI, and image builds use the Node version in .node-version', async () => {
  const pinned = (await readFile('.node-version', 'utf8')).trim();
  expect(pinned).toMatch(/^24\.\d+\.\d+$/);
  expect(/^FROM node:([\d.]+)-/m.exec(await readFile('Dockerfile', 'utf8'))?.[1]).toBe(pinned);
  for (const name of await readdir('.github/workflows')) {
    const workflow = await readFile(`.github/workflows/${name}`, 'utf8');
    expect(workflow, name).not.toMatch(/node-version:/);
    expect(workflow.match(/node-version-file: \.node-version/g)?.length ?? 0, name).toBe(
      workflow.match(/actions\/setup-node@/g)?.length ?? 0,
    );
  }
});

test('container images are pinned by digest', async () => {
  const dockerfile = await readFile('Dockerfile', 'utf8');
  const compose = await readFile('deploy/docker/compose.yml', 'utf8');
  const stages = new Set([...dockerfile.matchAll(/ AS (\S+)$/gm)].map((match) => match[1]));
  const images = [
    ...[...dockerfile.matchAll(/^(?:FROM |# syntax=)(\S+)/gm)].map((match) => match[1]),
    ...[...compose.matchAll(/^ *image: (.+)$/gm)].map((match) => match[1]),
  ].filter((image) => !stages.has(image) && !image?.startsWith('${VIBE_IMAGE:-'));
  expect(images).toHaveLength(4);
  for (const image of images) expect(image).toMatch(/^[a-z/]+:\d+\.\d+[\w.-]*@sha256:[0-9a-f]{64}$/);
});
