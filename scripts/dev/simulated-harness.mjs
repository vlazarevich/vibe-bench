// Stands in for Codex, Claude Code, and OpenCode in development. It answers the runner's
// discovery probes and tasks deterministically and never opens a network connection.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { crc32, deflateSync } from 'node:zlib';
import { simulatedModels } from './simulated-models.ts';

const [harness, ...args] = process.argv.slice(2);
const print = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
const option = (name) => args[args.indexOf(name) + 1];
const models = simulatedModels.filter((model) => model.harness === harness);

if (args.includes('--version')) print(`${harness} ${harness === 'opencode' ? '2' : '0'}.0.0-simulated`);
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
else runTask();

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

function runTask() {
  const prompt = readFileSync(0, 'utf8');
  const model = option('--model');
  const task = prompt.split('\n\nTask kind: ')[0];
  const seed = createHash('sha256').update(`${model}\n${task}`).digest();
  const kind = /^Task kind: (.*)$/m.exec(prompt)?.[1];
  const io = JSON.parse(/^Task IO: (.*)$/m.exec(prompt)?.[1] ?? '{"outputs":[]}');
  for (const output of io.outputs) {
    mkdirSync(dirname(output.path), { recursive: true });
    writeFileSync(output.path, file(output.kind, task, seed));
  }
  if (kind?.startsWith('coding-') && !io.outputs.length) writeFileSync('simulated-change.txt', answer(task, seed));
  const text = kind === 'browser-scenario' ? JSON.stringify({ steps: [{ kind: 'screenshot', path: 'page.png' }] }) : answer(task, seed);
  if (harness === 'codex') {
    writeFileSync(option('--output-last-message'), text);
    print({ type: 'turn.completed', usage: { input_tokens: prompt.length, output_tokens: text.length } });
  } else if (harness === 'claude')
    print({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      modelUsage: { [model]: { inputTokens: prompt.length, outputTokens: text.length } },
    });
  else {
    print({ type: 'text', part: { text } });
    print({ type: 'step_finish', part: { reason: 'stop' } });
  }
}

function answer(task, seed) {
  const openings = ['Here is a short draft.', 'A direct answer first.', 'Two points matter here.', 'One way to approach this:'];
  const details = [
    'It keeps the wording plain and the structure easy to scan.',
    'The main tradeoff is brevity against detail, and this version favours brevity.',
    'It assumes a reader who is new to the subject.',
    'The last step can be dropped if time is short.',
  ];
  return `${openings[seed[0] % 4]}\n\nTask: ${task.trim().slice(0, 200)}\n\n${details[seed[1] % 4]} ${details[(seed[1] + 1 + (seed[2] % 3)) % 4]}`;
}
function file(kind, task, seed) {
  if (kind === 'image') return png(seed);
  if (kind === 'code') return `export const answer = ${seed[0]};\n`;
  if (kind !== 'html') return `${answer(task, seed)}\n`;
  const escaped = task.trim().slice(0, 200).replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Simulated page</title>
<style>body{font:16px/1.5 system-ui;margin:0;background:hsl(${seed[0]} 40% 96%)}main{max-width:36rem;margin:10vh auto;padding:2rem;background:#fff;border-radius:12px}button{font:inherit;padding:.5rem 1rem;border:0;border-radius:8px;color:#fff;background:hsl(${seed[0]} 60% 35%)}</style>
<main><h1>Simulated page</h1><p>${escaped}</p><button onclick="count.textContent=Number(count.textContent)+1">Clicked <span id="count">0</span> times</button></main>
</html>
`;
}
/** A 320×200 gradient whose colours depend on the model and task. */
function png(seed) {
  const [width, height] = [320, 200];
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = y * (width * 3 + 1) + 1 + x * 3;
      const blend = (x / width + y / height) / 2;
      for (let channel = 0; channel < 3; channel++)
        rows[at + channel] = Math.round(seed[channel] * (1 - blend) + seed[channel + 3] * blend);
    }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}
