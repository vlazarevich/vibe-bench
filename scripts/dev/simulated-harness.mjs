// Stands in for Codex, Claude Code, and OpenCode in development. It answers the runner's
// discovery probes and tasks deterministically and never opens a network connection.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { executableVersion, isHeld, readControl, simulate, simulatedModels } from './simulator.ts';

const [harness, ...args] = process.argv.slice(2);
const print = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const models = simulatedModels.filter((model) => model.harness === harness);

if (args.includes('--version')) print(executableVersion(harness));
else if (harness === 'codex' && args[0] === 'login') print('Logged in using ChatGPT');
else if (harness === 'codex' && args[0] === 'app-server') answerCodexModels();
else if (harness === 'claude' && args[0] === 'auth') print({ loggedIn: true, authMethod: 'claude.ai' });
else if (harness === 'claude' && args.includes('stream-json')) answerClaudeModels();
else if (harness === 'opencode' && args[0] === 'api')
  print({
    data:
      args[1] === 'provider.list'
        ? [{ id: 'opencode-go', integrationID: 'opencode' }]
        : [{ id: 'opencode', connections: [{ type: 'credential', method: 'oauth' }] }],
  });
else if (harness === 'opencode' && args[0] === 'models') models.forEach((model) => print(model.id));
else await runTask();

function answerCodexModels() {
  createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method !== 'model/list') return;
    print({
      id: message.id,
      result: {
        data: models.map((model) => ({ model: model.id, displayName: model.name, inputModalities: ['text', 'image'] })),
      },
    });
    process.exit();
  });
}
function answerClaudeModels() {
  createInterface({ input: process.stdin }).on('line', (line) => {
    print({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: JSON.parse(line).request_id,
        response: { models: models.map((model) => ({ value: model.id, displayName: model.name })) },
      },
    });
    process.exit();
  });
}

async function runTask() {
  const prompt = readFileSync(0, 'utf8');
  const model = option('--model');
  const effort =
    option('--effort') ??
    option('--variant') ??
    /model_reasoning_effort="(.*)"/.exec(option('-c') ?? '')?.[1] ??
    'auto';
  const task = prompt.split('\n\nTask kind: ')[0];
  const control = () => readControl(process.env.SIMULATOR_CONTROL);
  while (isHeld(control(), process.cwd())) await setTimeout(200);
  if (control().failing.includes(harness)) return fail(`${harness}: provider returned 503 Service Unavailable\n`);
  const answer = simulate({
    harness,
    model,
    effort,
    task,
    kind: /^Task kind: (.*)$/m.exec(prompt)?.[1] ?? '',
    io: JSON.parse(/^Task IO: (.*)$/m.exec(prompt)?.[1] ?? '{"outputs":[],"browser":null}'),
  });
  if (answer.kind === 'failed') return fail(answer.stderr);
  for (const { path, bytes } of answer.files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  if (harness === 'codex') writeFileSync(option('--output-last-message'), answer.text);
  process.stdout.write(answer.stdout);
}
function fail(message) {
  process.stderr.write(message);
  process.exitCode = 1;
}
