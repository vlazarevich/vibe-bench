import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { readFile, access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSea } from 'node:sea';
import { chromium } from '@playwright/test';
import {
  ClaimRequest,
  ClaimReceipt,
  RunAssignment,
  PreparationReport,
  AttemptReport,
  SpooledAttemptReport,
  ArtifactChunk,
  ArtifactChunkReceipt,
  ARTIFACT_CHUNK_BYTES,
  WORK_PROTOCOL,
  WorkReceipt,
  TaskIO,
} from '../../../packages/contracts/src/work.ts';
import { contentDigest } from '../../../packages/contracts/src/canonical.ts';
import { acquireLocalLock } from '../../../scripts/local-lock.ts';
import { durableDirectory, durableWrite } from './spool.ts';
import { prepareMaterials, PreparedMaterials, createWorkspace, taskWorkspace, safeFile } from './materials.ts';
import { executeAdapter, checkExecutable, Unavailable, type Executables } from './adapters.ts';
import { collectResults, captureInputs, diagnostics, metadata, declaredArtifacts, imageType } from './artifacts.ts';
import { runtimeRoot, workerPost, reconnectDelay, UpgradeRequired } from './configuration.ts';
import { RuntimeConfiguration } from '../../../packages/contracts/src/access.ts';
import { Interrupted, executionSignal, RunCancelled } from './processes/run.ts';

type WorkerOptions = { configuration: RuntimeConfiguration; stateRoot: string; executables: Executables };
async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
async function readAssignment(path: string) {
  return RunAssignment.parse(JSON.parse(await readFile(path, 'utf8')));
}
/** Splits spooled artifact bytes into aligned protocol chunks; empty artifacts need none. */
export function artifactChunks(
  report: { protocol: number; runtimeId: string; assignmentId: string; runId: string; attemptId: string },
  artifacts: { id: string; base64: string }[],
): ArtifactChunk[] {
  return artifacts.flatMap((artifact) => {
    const bytes = Buffer.from(artifact.base64, 'base64');
    const chunks: ArtifactChunk[] = [];
    for (let offset = 0; offset < bytes.length; offset += ARTIFACT_CHUNK_BYTES)
      chunks.push(
        ArtifactChunk.parse({
          protocol: report.protocol,
          runtimeId: report.runtimeId,
          assignmentId: report.assignmentId,
          runId: report.runId,
          attemptId: report.attemptId,
          artifactId: artifact.id,
          offset,
          base64: bytes.subarray(offset, offset + ARTIFACT_CHUNK_BYTES).toString('base64'),
        }),
      );
    return chunks;
  });
}
async function uploadAssignment(
  options: WorkerOptions,
  assignment: RunAssignment,
  root: string,
  accepted: () => void = () => {},
) {
  const directory = join(root, assignment.runId);
  const reports: { kind: 'preparation' | 'attempt'; path: string; terminalPath?: string }[] = [
    { kind: 'preparation', path: join(directory, 'preparation.json') },
  ];
  for (const slot of assignment.attempts)
    reports.push(
      {
        kind: 'attempt',
        path: join(directory, slot.attemptId, 'started.json'),
        terminalPath: join(directory, slot.attemptId, 'terminal.json'),
      },
      { kind: 'attempt', path: join(directory, slot.attemptId, 'terminal.json') },
    );
  for (const report of reports) {
    if (!(await exists(report.path))) {
      if (report.terminalPath && (await exists(report.terminalPath))) continue;
      return;
    }
    const saved =
      report.kind === 'preparation'
        ? PreparationReport.parse(JSON.parse(await readFile(report.path, 'utf8')))
        : SpooledAttemptReport.parse(JSON.parse(await readFile(report.path, 'utf8')));
    const { body, artifacts } =
      'kind' in saved && saved.kind === 'terminal'
        ? (({ artifacts, ...wire }) => ({ body: wire, artifacts }))(saved)
        : { body: saved, artifacts: [] };
    if (
      body.runtimeId !== options.configuration.runtimeId ||
      body.assignmentId !== assignment.assignmentId ||
      body.runId !== assignment.runId
    )
      throw new Error('Saved report identity mismatch');
    const receiptPath = join(directory, 'receipts', `${body.reportId}.json`);
    if (await exists(receiptPath)) {
      const saved = WorkReceipt.parse(JSON.parse(await readFile(receiptPath, 'utf8')));
      if (saved.reportId !== body.reportId || saved.runId !== body.runId)
        throw new Error('Saved receipt identity mismatch');
      continue;
    }
    // Chunk replays are idempotent on the server, so recovery resends every slice before the report.
    if ('attemptId' in body)
      for (const chunk of artifactChunks(body, artifacts)) {
        const receipt = ArtifactChunkReceipt.parse(
          await workerPost(options.configuration, '/api/worker/artifact-chunks', chunk),
        );
        if (
          receipt.artifactId !== chunk.artifactId ||
          receipt.offset !== chunk.offset ||
          receipt.bytes !== Buffer.from(chunk.base64, 'base64').length
        )
          throw new Error('Artifact chunk receipt mismatch');
      }
    const receipt = WorkReceipt.parse(
      await workerPost(
        options.configuration,
        report.kind === 'preparation' ? '/api/worker/preparations' : '/api/worker/attempts',
        report.kind === 'preparation' ? body : AttemptReport.parse(body),
      ),
    );
    if (receipt.reportId !== body.reportId || receipt.runId !== body.runId)
      throw new Error('Worker receipt identity mismatch');
    await durableWrite(receiptPath, receipt, 'create');
    accepted();
  }
}
export async function runWorkerOnce(options: WorkerOptions) {
  const root = join(runtimeRoot(options.stateRoot, options.configuration), 'work');
  await durableDirectory(root);
  const release = await acquireLocalLock(root);
  try {
    const currentPath = join(root, 'assignment.json');
    const claimPath = join(root, 'claim.json');
    let assignment: RunAssignment;
    const executablesPath = join(root, 'executables.json');
    if ((await exists(currentPath)) && (await exists(executablesPath)))
      options = {
        ...options,
        executables: z
          .object({ codex: z.string().optional(), claude: z.string().optional(), opencode: z.string().optional() })
          .strict()
          .parse(JSON.parse(await readFile(executablesPath, 'utf8'))),
      };
    else {
      await durableWrite(executablesPath, options.executables);
    }
    if (await exists(currentPath)) assignment = await readAssignment(currentPath);
    else {
      const saved = (await exists(claimPath))
        ? z
            .looseObject({ protocol: z.number(), runtimeId: z.string() })
            .parse(JSON.parse(await readFile(claimPath, 'utf8')))
        : undefined;
      if (saved && saved.runtimeId !== options.configuration.runtimeId)
        throw new Error('Worker state belongs to another runtime');
      // The dashboard rejects claims from another worker protocol, so an older saved claim is replaced, not replayed.
      const claim =
        saved?.protocol === WORK_PROTOCOL
          ? ClaimRequest.parse(saved)
          : ClaimRequest.parse({
              protocol: WORK_PROTOCOL,
              requestId: randomUUID(),
              runtimeId: options.configuration.runtimeId,
            });
      await durableWrite(claimPath, claim);
      const receipt = ClaimReceipt.parse(await workerPost(options.configuration, '/api/worker/claims', claim));
      if (receipt.requestId !== claim.requestId) throw new Error('Claim receipt identity mismatch');
      await durableWrite(join(root, 'claims', `${claim.requestId}.json`), receipt, 'create');
      if (receipt.kind === 'idle') {
        await durableWrite(claimPath, { ...claim, requestId: randomUUID() });
        return { kind: 'idle' } as const;
      }
      assignment = receipt;
      await durableWrite(currentPath, assignment);
      await durableWrite(join(root, assignment.runId, 'assignment.json'), assignment, 'create');
    }
    let uploading: Promise<void> | null = null;
    let failures = 0;
    let retryAt = 0;
    let uploadError: unknown;
    const accepted = () => {
      failures = 0;
      retryAt = 0;
      uploadError = undefined;
    };
    const upload = () => {
      if (uploading || Date.now() < retryAt) return;
      uploading = uploadAssignment(options, assignment, root, accepted)
        .catch((error: unknown) => {
          uploadError = error;
          // Only an update helps. The saved results stay, and the run's end reports the instructions.
          if (error instanceof UpgradeRequired) {
            retryAt = Infinity;
            return;
          }
          failures++;
          retryAt = Date.now() + reconnectDelay(failures);
          process.stderr.write(`Saved result delivery unavailable. Retrying in ${reconnectDelay(failures) / 1000}s.\n`);
        })
        .finally(() => {
          uploading = null;
        });
    };
    const controller = new AbortController();
    let heartbeat: Promise<void> | null = null;
    const beat = () =>
      (heartbeat ??= workerPost(options.configuration, '/api/worker/heartbeat', { runId: assignment.runId })
        .then((value) => {
          if (z.object({ cancelled: z.boolean() }).parse(value).cancelled) controller.abort();
        })
        .catch(() => {})
        .finally(() => {
          heartbeat = null;
        }));
    // A durable cancellation survives restart even while the dashboard is unreachable.
    if (await exists(join(root, assignment.runId, 'cancelled.json'))) controller.abort();
    else await beat();
    if (!controller.signal.aborted) await checkSavedProtocol(join(root, assignment.runId));
    const presence = setInterval(() => void beat(), 2000);
    const timer = setInterval(() => {
      if (!controller.signal.aborted) upload();
    }, 250);
    if (!controller.signal.aborted) upload();
    try {
      await executionSignal.run(controller.signal, () => executeAssignment(options, assignment, root));
    } catch (error) {
      if (!(error instanceof RunCancelled)) throw error;
    } finally {
      clearInterval(timer);
      clearInterval(presence);
      await heartbeat;
      await uploading;
    }
    if (controller.signal.aborted) {
      const cancelledPath = join(root, assignment.runId, 'cancelled.json');
      if (!(await exists(cancelledPath)))
        await durableWrite(cancelledPath, { runId: assignment.runId, cancelledAt: new Date().toISOString() }, 'create');
      await durableWrite(claimPath, {
        protocol: WORK_PROTOCOL,
        requestId: randomUUID(),
        runtimeId: options.configuration.runtimeId,
      });
      await rm(currentPath);
      return { kind: 'finished', runId: assignment.runId, cancelled: true } as const;
    }
    if (uploadError !== undefined && Date.now() < retryAt) throw uploadError;
    await uploadAssignment(options, assignment, root, accepted);
    await durableWrite(claimPath, {
      protocol: WORK_PROTOCOL,
      requestId: randomUUID(),
      runtimeId: options.configuration.runtimeId,
    });
    await rm(currentPath);
    return { kind: 'finished', runId: assignment.runId } as const;
  } finally {
    await release();
  }
}
/** Reports are immutable, so work begun under another protocol cannot be delivered by this version. */
async function checkSavedProtocol(directory: string) {
  const path = join(directory, 'preparation.json');
  if (!(await exists(path))) return;
  const { protocol } = z.looseObject({ protocol: z.number() }).parse(JSON.parse(await readFile(path, 'utf8')));
  if (protocol !== WORK_PROTOCOL)
    throw new UpgradeRequired(
      `This runner has unfinished work saved under worker protocol ${protocol}, but uses protocol ${WORK_PROTOCOL}. Finish it with the runner and dashboard versions that started it, or cancel the run in the dashboard. Then start this runner again.`,
    );
}
async function executeAssignment(options: WorkerOptions, assignment: RunAssignment, root: string) {
  if (executionSignal.getStore()?.aborted) throw new RunCancelled();
  const { digest, ...snapshot } = assignment.snapshot;
  if (
    digest !== contentDigest(snapshot) ||
    snapshot.content.digest !==
      contentDigest({ schemaVersion: snapshot.content.schemaVersion, definition: snapshot.content.definition }) ||
    snapshot.runtimeId !== options.configuration.runtimeId
  )
    throw new Error('Assignment snapshot integrity failed');
  const directory = join(root, assignment.runId);
  await durableDirectory(directory);
  const identity = {
    protocol: WORK_PROTOCOL,
    runtimeId: options.configuration.runtimeId,
    assignmentId: assignment.assignmentId,
    runId: assignment.runId,
  } as const;
  if (
    (
      await Promise.all(assignment.attempts.map((slot) => exists(join(directory, slot.attemptId, 'terminal.json'))))
    ).every(Boolean)
  )
    return;
  let materials: PreparedMaterials | undefined;
  const preparationPath = join(directory, 'preparation.json');
  let preparation: PreparationReport;
  if (await exists(preparationPath))
    preparation = PreparationReport.parse(JSON.parse(await readFile(preparationPath, 'utf8')));
  else {
    try {
      materials = await prepareMaterials(snapshot.content.definition.materials, join(directory, 'materials'));
      const { kind } = materials;
      preparation = PreparationReport.parse({
        ...identity,
        reportId: randomUUID(),
        preparation:
          kind === 'none'
            ? materials
            : {
                kind,
                commit: materials.commit,
                manifestDigest: materials.manifestDigest,
                manifest: materials.manifest,
              },
      });
    } catch (error) {
      if (error instanceof Interrupted || error instanceof RunCancelled) throw error;
      preparation = PreparationReport.parse({
        ...identity,
        reportId: randomUUID(),
        preparation: { kind: 'failed', reason: 'Repository preparation failed. See local Git diagnostics.' },
      });
    }
    await durableWrite(preparationPath, preparation, 'create');
  }
  if (preparation.preparation.kind !== 'failed' && !materials) {
    materials = PreparedMaterials.parse(
      JSON.parse(await readFile(join(directory, 'materials', 'prepared.json'), 'utf8')),
    );
    if (
      materials.kind !== preparation.preparation.kind ||
      (materials.kind === 'repository' &&
        preparation.preparation.kind === 'repository' &&
        (materials.commit !== preparation.preparation.commit ||
          materials.manifestDigest !== preparation.preparation.manifestDigest ||
          contentDigest(materials.manifest) !== materials.manifestDigest))
    )
      throw new Error('Saved materials do not match immutable preparation');
  }
  for (const slot of assignment.attempts) {
    if (executionSignal.getStore()?.aborted) throw new RunCancelled();
    const attemptDirectory = join(directory, slot.attemptId);
    await durableDirectory(attemptDirectory);
    const terminalPath = join(attemptDirectory, 'terminal.json');
    if (await exists(terminalPath)) {
      SpooledAttemptReport.parse(JSON.parse(await readFile(terminalPath, 'utf8')));
      continue;
    }
    const task = snapshot.content.definition.categories
      .flatMap((category) => category.tasks)
      .find((task) => task.id === slot.taskId);
    const entrant = snapshot.entrants.find((entrant) => entrant.id === slot.entrantId);
    if (!task || !entrant || !snapshot.selectedTaskIds.includes(task.id))
      throw new Error('Assignment attempt association failed');
    let observed: { executableVersion: string | null; model: string | null } = { executableVersion: null, model: null };
    let artifacts: Awaited<ReturnType<typeof diagnostics>> = [];
    let outcome: Extract<AttemptReport, { kind: 'terminal' }>['outcome'];
    const startedPath = join(attemptDirectory, 'started.json');
    let context: { io: TaskIO; workspace: string } | null = null;
    try {
      if (await exists(startedPath))
        throw new Error('Attempt was started before interruption. Execution is uncertain and was not relaunched.');
      if (!materials) throw new Error('Repository preparation failed');
      const executable =
        snapshot.source === 'fixture' ? process.execPath : await checkExecutable(options.executables[entrant.harness]);
      const defaults = TaskIO.parse({
        inputs: [],
        outputs:
          task.kind === 'image-generation'
            ? [{ path: 'result.png', kind: 'image' }]
            : ['html-static', 'html-interactive'].includes(task.kind)
              ? [{ path: 'index.html', kind: 'html' }]
              : [],
        browser: null,
      });
      const io = materials.kind === 'repository' ? (materials.manifest.tasks[task.id] ?? defaults) : defaults;
      if (entrant.harness === 'opencode' && snapshot.source === 'live' && !entrant.model.startsWith('opencode-go/'))
        throw new Unavailable('OpenCode Go requires an opencode-go provider model');
      if (task.kind === 'browser-scenario' || io.outputs.some((output) => output.kind === 'image'))
        await checkExecutable(chromium.executablePath());
      if (task.kind === 'browser-scenario' && !io.browser)
        throw new Unavailable('Browser scenario requires a declared starting context');
      if (['image-editing', 'image-understanding'].includes(task.kind) && !io.inputs.length)
        throw new Unavailable('Image task requires declared input images');
      const checkout = join(attemptDirectory, 'workspace');
      await createWorkspace(materials, checkout, attemptDirectory);
      const workspace = await taskWorkspace(checkout, task.path);
      context = { io, workspace };
      for (const input of io.inputs) {
        const bytes = await safeFile(workspace, input);
        if (['image-editing', 'image-understanding'].includes(task.kind)) await imageType(bytes);
      }
      const inputs = await captureInputs(task, io, workspace);
      const started = AttemptReport.parse({
        ...identity,
        reportId: randomUUID(),
        kind: 'started',
        attemptId: slot.attemptId,
        startedAt: new Date().toISOString(),
      });
      await durableWrite(startedPath, started, 'create');
      const { checks: _checks, ...visibleIO } = io;
      const prompt = `${task.prompt}\n\nTask kind: ${task.kind}\nTask IO: ${JSON.stringify(visibleIO)}\n${task.kind === 'browser-scenario' ? 'Return only a JSON object with steps. Each step has kind click and selector, fill and selector/value, expect-text and selector/text, or screenshot and path. The runner opens the starting page before your steps. Do not create recordings yourself.' : 'Create the declared output files in this workspace. Return your final answer separately from tool logs.'}`;
      const adapter = await executeAdapter({
        entrant,
        executable,
        workspace,
        directory: attemptDirectory,
        prompt,
        images: ['image-editing', 'image-understanding'].includes(task.kind)
          ? io.inputs.map((path) => join(workspace, path))
          : [],
        writable: !['text-generation', 'text-editing', 'image-understanding', 'browser-scenario'].includes(task.kind),
        ...(snapshot.source === 'fixture'
          ? {
              prefix: isSea()
                ? ['--internal-configured-fixture', entrant.harness]
                : [
                    fileURLToPath(new URL('../../../tests/fixtures/configured-harness.mjs', import.meta.url)),
                    entrant.harness,
                  ],
            }
          : {}),
      });
      observed = adapter.observed;
      const collected = await collectResults({
        task,
        io,
        workspace,
        directory: attemptDirectory,
        materials,
        text: adapter.text,
        timeoutMs: entrant.settings.timeoutMs,
      });
      collected.result.inputs = inputs.map((item) => ({ artifactId: item.id, kind: item.kind as 'text' | 'image' }));
      artifacts = [...inputs, ...collected.artifacts, ...(await diagnostics(attemptDirectory))];
      if (artifacts.length > 32 || artifacts.reduce((sum, item) => sum + item.bytes, 0) > 8_000_000)
        throw new Error('Result bundle including original inputs exceeds limit');
      outcome = { kind: 'completed', summary: adapter.text, result: collected.result, artifacts: metadata(artifacts) };
    } catch (error) {
      if (error instanceof Interrupted || error instanceof RunCancelled) throw error;
      artifacts = await diagnostics(attemptDirectory);
      if (context)
        for (const output of context.io.outputs) {
          try {
            const partial = await declaredArtifacts({ ...context.io, outputs: [output] }, context.workspace);
            if (
              artifacts.length < 31 &&
              artifacts.reduce((sum, item) => sum + item.bytes, 0) +
                partial.reduce((sum, item) => sum + item.bytes, 0) <=
                8_000_000
            )
              artifacts.push(...partial);
          } catch {}
        }
      outcome = {
        kind: error instanceof Unavailable ? 'skipped' : 'failed',
        reason: (error instanceof Error ? error.message : 'Execution failed').slice(0, 4000),
        artifacts: metadata(artifacts),
      };
    }
    const terminal = SpooledAttemptReport.parse({
      ...identity,
      reportId: randomUUID(),
      kind: 'terminal',
      attemptId: slot.attemptId,
      outcome,
      artifacts,
      observed,
    });
    await durableWrite(terminalPath, terminal, 'create');
  }
}
