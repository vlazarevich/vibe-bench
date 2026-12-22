/** Records the sample browser task again: node --import tsx scripts/dev/recording/record.ts */
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BrowserPlan, runBrowserScenario } from '../../../apps/runner/src/browser-scenario.ts';
import { repositoryFiles } from '../repository.ts';
import { browserSteps, samplePage } from '../simulator.ts';

// The trace stores its directory, so this must not be a personal path. It also lists source files, which are removed below.
const directory = '/tmp/field-notes-recording';
await rm(directory, { recursive: true, force: true });
const workspace = join(directory, 'workspace');
await mkdir(dirname(join(workspace, samplePage)), { recursive: true });
await writeFile(join(workspace, samplePage), repositoryFiles[samplePage]!);
const browser = { kind: 'local' as const, entry: samplePage, instructions: '' };
const plan = BrowserPlan.parse({ steps: browserSteps(browser) });
const { video, trace, steps } = await runBrowserScenario({
  workspace,
  directory: join(directory, 'browser'),
  browser,
  plan,
  timeoutMs: 30_000,
});
const files = {
  'recording.webm': video,
  'trace.zip': trace,
  'page.png': join(directory, 'browser/page.png'),
  ...Object.fromEntries(steps.map((step, index) => [`replay-${index}.jpg`, step.path])),
};
for (const [name, path] of Object.entries(files)) await copyFile(path, join(import.meta.dirname, name));
execFileSync('zip', ['-dq', join(import.meta.dirname, 'trace.zip'), 'trace.stacks']);
await rm(directory, { recursive: true });
