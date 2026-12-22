/**
 * Direct loading. It calls the server's own operations inside one transaction and hands them the
 * results the simulated harnesses would have produced, so no HTTP, runner, browser, or waiting is
 * involved and every rule the server enforces still applies.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type pg from 'pg';
import { contentDigest } from '../../packages/contracts/src/canonical.ts';
import {
  ConfiguredRunId,
  CreateConfiguredRun,
  type AttemptOutcome,
  type Preparation,
  type ResultDescriptor,
} from '../../packages/contracts/src/configured-runs.ts';
import { GradingSessionId, SaveJudgment } from '../../packages/contracts/src/blind-grading.ts';
import { RepositoryManifest, TaskIO } from '../../packages/contracts/src/task-io.ts';
import { SaveSuite, SuiteId, TaskDefinition } from '../../packages/contracts/src/suites.ts';
import {
  AttemptReport,
  ClaimRequest,
  PreparationReport,
  WORK_PROTOCOL,
  type InlineArtifact,
} from '../../packages/contracts/src/work.ts';
import { artifact, collectResults, metadata } from '../../apps/runner/src/artifacts.ts';
import { artifactChunks } from '../../apps/runner/src/execution.ts';
import { createWorkspace, type PreparedMaterials } from '../../apps/runner/src/materials.ts';
import { createGrading, saveGradingJudgment, submitGrading } from '../../apps/server/src/features/blind-grading.ts';
import {
  acceptArtifactChunk,
  acceptAttemptReport,
  acceptPreparation,
  cancelRun,
  claimRun,
  createConfiguredRun,
  readConfiguredRun,
} from '../../apps/server/src/features/configured-runs.ts';
import { createSuite, saveSuite } from '../../apps/server/src/features/suites.ts';
import type { z } from 'zod';
import { effortOf, manifest, runs, suites } from './dataset.ts';
import { DevError } from './environment.ts';
import { buildRepository, gitEnvironment, repositoryFiles } from './repository.ts';
import type { Workflows } from './seed.ts';
import { browserSteps, executableVersion, observedModel, simulate } from './simulator.ts';

type Artifact = z.infer<typeof InlineArtifact>;
type Task = z.infer<typeof TaskDefinition>;
type Coded = { files: Artifact[]; result: Extract<ResultDescriptor, { kind: 'code' }> };
export type PreparedResults = {
  preparation: Extract<Preparation, { kind: 'repository' }>;
  coded: Map<string, Coded>;
  recording: Record<'video' | 'trace' | 'page' | 'steps', Buffer | Buffer[]>;
};

const codedKey = (task: Task, files: { path: string; bytes: Buffer }[]) =>
  JSON.stringify([task.id, files.map((file) => file.bytes.toString())]);
const ioOf = (task: Task, repository: boolean) =>
  TaskIO.parse(
    (repository ? manifest.tasks[task.id] : undefined) ?? {
      inputs: [],
      outputs:
        task.kind === 'image-generation'
          ? [{ path: 'result.png', kind: 'image' }]
          : ['html-static', 'html-interactive'].includes(task.kind)
            ? [{ path: 'index.html', kind: 'html' }]
            : [],
      browser: null,
    },
  );

/** Computes patches and check results by applying each distinct change once with the runner's own collection. */
export async function prepareResults(root: string): Promise<PreparedResults> {
  const repository = await buildRepository(root);
  const parsed = RepositoryManifest.parse(manifest);
  const directory = await mkdtemp(join(tmpdir(), 'vibe-dataset-'));
  const environment = { ...process.env };
  try {
    // Collection runs Git and the sample checks with this process's environment.
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, gitEnvironment(), {
      PATH: [dirname(process.execPath), environment.PATH].join(delimiter),
    });
    const head = (await readFile(join(repository, 'packed-refs'), 'utf8').catch(() => '')).match(
      /^([a-f0-9]{40,64}) refs\/heads\/main$/m,
    )?.[1];
    const commit = head ?? (await readFile(join(repository, 'refs/heads/main'), 'utf8')).trim();
    const preparation = {
      kind: 'repository' as const,
      commit,
      manifestDigest: contentDigest(parsed),
      manifest: parsed,
    };
    const materials: PreparedMaterials = { ...preparation, repository };
    const coded: PreparedResults['coded'] = new Map();
    const workspace = join(directory, 'workspace');
    await createWorkspace(materials, workspace, directory);
    for (const run of runs) {
      const definition = suites.find((suite) => suite.name === run.suite)?.versions[run.version]?.definition;
      const tasks = definition?.categories.flatMap((category) => category.tasks) ?? [];
      for (const task of tasks.map((item) => TaskDefinition.parse(item)))
        for (const entrant of run.entrants) {
          if (!task.kind.startsWith('coding-')) continue;
          const io = ioOf(task, true);
          const answer = simulate({
            harness: entrant.harness,
            model: entrant.model,
            effort: effortOf(entrant),
            task: task.prompt,
            kind: task.kind,
            io,
          });
          if (answer.kind === 'failed' || coded.has(codedKey(task, answer.files))) continue;
          for (const file of answer.files) await writeFile(join(workspace, file.path), file.bytes);
          const { artifacts, result } = await collectResults({
            task,
            io,
            workspace,
            directory,
            materials,
            text: answer.text,
            timeoutMs: 30_000,
          });
          if (result.kind !== 'code') throw new Error('Expected a code result');
          coded.set(codedKey(task, answer.files), { files: artifacts, result });
          for (const file of answer.files)
            await writeFile(join(workspace, file.path), repositoryFiles[file.path] ?? '');
        }
    }
    const file = (name: string) => readFile(new URL(`./recording/${name}`, import.meta.url));
    const steps = browserSteps(TaskIO.parse(Object.values(manifest.tasks).find((io) => io.browser)).browser);
    return {
      preparation,
      coded,
      recording: {
        video: await file('recording.webm'),
        trace: await file('trace.zip'),
        page: await file('page.png'),
        steps: await Promise.all(steps.map((_, index) => file(`replay-${index}.jpg`))),
      },
    };
  } finally {
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, environment);
    await rm(directory, { recursive: true, force: true });
  }
}

/** What the runner would have collected for one completed answer. */
function collect(
  task: Task,
  io: TaskIO,
  answer: { text: string; files: { path: string; bytes: Buffer }[] },
  prepared: PreparedResults,
): { artifacts: Artifact[]; result: ResultDescriptor } {
  switch (task.kind) {
    case 'text-generation':
    case 'text-editing':
    case 'image-understanding':
      return {
        artifacts: [artifact('answer.txt', 'text', 'text/plain', Buffer.from(answer.text))],
        result: { kind: 'text' },
      };
    case 'image-generation':
    case 'image-editing': {
      const artifacts = answer.files.map((file) => artifact(file.path, 'image', 'image/png', file.bytes));
      return { artifacts, result: { kind: 'image', artifactIds: artifacts.map((item) => item.id) } };
    }
    case 'html-static':
    case 'html-interactive': {
      const page = artifact('index.html', 'html', 'text/html', answer.files[0]!.bytes);
      return { artifacts: [page], result: { kind: 'html', entryArtifactId: page.id, assetArtifactIds: [] } };
    }
    case 'coding-bugfix':
    case 'coding-feature': {
      const { files, result } = prepared.coded.get(codedKey(task, answer.files))!;
      const artifacts = files.map((file) => ({ ...file, id: randomUUID() }));
      return {
        artifacts,
        result: {
          ...result,
          patchArtifactId: artifacts[files.findIndex((file) => file.id === result.patchArtifactId)]!.id,
        },
      };
    }
    case 'browser-scenario': {
      const { video, trace, page, steps } = prepared.recording as {
        video: Buffer;
        trace: Buffer;
        page: Buffer;
        steps: Buffer[];
      };
      const recording = artifact('browser/recording.webm', 'recording', 'video/webm', video);
      const screenshot = artifact('browser/page.png', 'image', 'image/png', page);
      const replays = steps.map((bytes, index) =>
        artifact(`browser/replay-${index}.jpg`, 'image', 'image/jpeg', bytes),
      );
      return {
        artifacts: [
          recording,
          artifact('browser/trace.zip', 'diagnostic', 'application/zip', trace),
          screenshot,
          ...replays,
        ],
        result: {
          kind: 'browser',
          recordingArtifactId: recording.id,
          format: 'webm',
          screenshotArtifactIds: [screenshot.id, ...replays.map((item) => item.id)],
          steps: browserSteps(io.browser).map((step, index) => ({
            action: step.kind,
            target: 'selector' in step ? step.selector! : 'path' in step ? step.path! : '',
            url: io.browser?.kind === 'local' ? `/${io.browser.entry}` : '',
            screenshotArtifactId: replays[index]!.id,
          })),
        },
      };
    }
  }
}

export function directWorkflows(
  pool: pg.Pool,
  runtimeId: string,
  reviewer: string,
  prepared: PreparedResults,
): Workflows {
  async function execute(runId: string) {
    const claim = await claimRun(
      pool,
      ClaimRequest.parse({ protocol: WORK_PROTOCOL, requestId: randomUUID(), runtimeId }),
    );
    if (claim.kind !== 'assigned' || claim.runId !== runId)
      throw new DevError(
        'The runner is working on a run. Let it finish, or cancel it in Runs, then retry. Nothing was loaded.',
      );
    const identity = { protocol: WORK_PROTOCOL, runtimeId, assignmentId: claim.assignmentId, runId };
    const { definition } = claim.snapshot.content;
    const repository = definition.materials.kind === 'repository';
    // The sample repository has one branch.
    const missing = definition.materials.kind === 'repository' && definition.materials.requestedRef !== 'main';
    const preparation: Preparation = missing
      ? { kind: 'failed', reason: 'Repository preparation failed. See local Git diagnostics.' }
      : repository
        ? prepared.preparation
        : { kind: 'none' };
    await acceptPreparation(pool, PreparationReport.parse({ ...identity, reportId: randomUUID(), preparation }));
    for (const slot of claim.attempts) {
      const task = definition.categories.flatMap((category) => category.tasks).find((item) => item.id === slot.taskId)!;
      const entrant = claim.snapshot.entrants.find((item) => item.id === slot.entrantId)!;
      const report = async (
        outcome: AttemptOutcome,
        artifacts: Artifact[] = [],
        observed: object = { executableVersion: null, model: null },
      ) => {
        for (const chunk of artifactChunks({ ...identity, attemptId: slot.attemptId }, artifacts))
          await acceptArtifactChunk(pool, chunk);
        await acceptAttemptReport(
          pool,
          AttemptReport.parse({
            ...identity,
            reportId: randomUUID(),
            kind: 'terminal',
            attemptId: slot.attemptId,
            outcome,
            observed,
          }),
        );
      };
      if (missing) {
        await report({ kind: 'failed', reason: 'Repository preparation failed', artifacts: [] });
        continue;
      }
      const io = ioOf(task, repository);
      if (task.kind === 'browser-scenario' && !io.browser) {
        await report({
          kind: 'skipped',
          reason: 'Browser scenario requires a declared starting context',
          artifacts: [],
        });
        continue;
      }
      await acceptAttemptReport(
        pool,
        AttemptReport.parse({
          ...identity,
          reportId: randomUUID(),
          kind: 'started',
          attemptId: slot.attemptId,
          startedAt: new Date().toISOString(),
        }),
      );
      const answer = simulate({
        harness: entrant.harness,
        model: entrant.model,
        effort: effortOf(entrant),
        task: task.prompt,
        kind: task.kind,
        io,
      });
      const logs = [
        artifact(
          'diagnostics/stdout.log',
          'diagnostic',
          'text/plain',
          Buffer.from(answer.kind === 'completed' ? answer.stdout : ''),
        ),
        artifact(
          'diagnostics/stderr.log',
          'diagnostic',
          'text/plain',
          Buffer.from(answer.kind === 'failed' ? answer.stderr : ''),
        ),
      ];
      if (answer.kind === 'failed') {
        // The runner keeps declared outputs of failed attempts, including files that were there before.
        const partial = repository
          ? io.outputs.flatMap(({ path, kind }) =>
              repositoryFiles[path] === undefined
                ? []
                : [artifact(path, kind, 'text/javascript', Buffer.from(repositoryFiles[path]))],
            )
          : [];
        await report(
          { kind: 'failed', reason: 'Harness exited with code 1', artifacts: metadata([...logs, ...partial]) },
          [...logs, ...partial],
        );
        continue;
      }
      const image = task.kind !== 'text-editing';
      const inputs = ['text-editing', 'image-editing', 'image-understanding'].includes(task.kind)
        ? io.inputs.map((path, index) =>
            artifact(
              `inputs/${index}${image ? '.png' : '.txt'}`,
              image ? 'image' : 'text',
              image ? 'image/png' : 'text/plain',
              Buffer.from(repositoryFiles[path]!),
            ),
          )
        : [];
      const { artifacts: outputs, result } = collect(task, io, answer, prepared);
      const artifacts = [...inputs, ...outputs, ...logs];
      await report(
        {
          kind: 'completed',
          summary: answer.text,
          result: {
            ...result,
            inputs: inputs.map((item) => ({ artifactId: item.id, kind: image ? 'image' : 'text' })),
          },
          artifacts: metadata(artifacts),
        },
        artifacts,
        { executableVersion: executableVersion(entrant.harness), model: observedModel(entrant.harness, entrant.model) },
      );
    }
  }
  const session = (id: string) => GradingSessionId.parse(id);
  return {
    createSuite: (definition) => createSuite(pool, { definition }),
    saveSuite: (suiteId, change) => saveSuite(pool, SuiteId.parse(suiteId), SaveSuite.parse(change)),
    createRun: async (input) => (await createConfiguredRun(pool, CreateConfiguredRun.parse(input))).runId,
    cancelRun: async (id) => void (await cancelRun(pool, id)),
    async finishRun(id) {
      const { status } = await readConfiguredRun(pool, ConfiguredRunId.parse(id));
      if (status === 'queued') await execute(id);
      else if (status === 'running')
        throw new DevError(
          'A sample run is still in progress. Let the runner finish it, then retry. Nothing was loaded.',
        );
    },
    startGrading: ({ reviewId, ...options }) => createGrading(pool, reviewId, reviewer, options),
    judge: async (id, command) =>
      void (await saveGradingJudgment(pool, session(id), reviewer, SaveJudgment.parse(command))),
    submit: async (id) => void (await submitGrading(pool, session(id), reviewer)),
  };
}
