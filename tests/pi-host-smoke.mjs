import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const piRoot = process.env.MEMORY_CARDS_PI_PACKAGE_DIR;
if (!piRoot) throw new Error('Set MEMORY_CARDS_PI_PACKAGE_DIR to the installed @earendil-works/pi-coding-agent package folder');
const pi = path.resolve(piRoot, 'dist/bundle/cli.js');
const streamUrl = pathToFileURL(path.resolve(piRoot, '../pi-ai/dist/utils/event-stream.js')).href;
const repo = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-pi-host-smoke-'));
const cwd = path.join(temp, 'work');
const profile = path.join(temp, 'profile');
const state = path.join(temp, 'state');
const fixture = path.join(temp, 'default-proof', 'SKILL.md');
const provider = path.join(temp, 'provider.mjs');
const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TMP: temp, TEMP: temp, HOME: temp, USERPROFILE: temp,
  PI_CODING_AGENT_DIR: profile, MEMORY_CARDS_PROJECT_DIR: cwd, MEMORY_CARDS_HOME: state };
const run = (program, args) => execFileSync(process.execPath, [program, ...args], {
  cwd, env, encoding: 'utf8', timeout: 20000, maxBuffer: 2 * 1024 * 1024
});
try {
  for (const dir of [cwd, profile, path.dirname(fixture)]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(fixture, '---\nname: default-proof\ndescription: synthetic host skill\n---\nPreserve this skill.');
  fs.writeFileSync(provider, `
import { createAssistantMessageEventStream } from ${JSON.stringify(streamUrl)};
export default function(pi) {
  pi.registerProvider('mc-fixture', {
    api: 'mc-local-stream', baseUrl: 'https://example.invalid', apiKey: 'local-fixture',
    models: [{ id: 'memory-test', name: 'Memory test', reasoning: false, input: ['text'], contextWindow: 16384,
      maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const transcript = JSON.stringify(context.messages);
      const toolWorked = transcript.includes('Golden fixture evidence') && context.messages.some(m => m.role === 'toolResult');
      const valid = transcript.includes('memory-cards eligible') && transcript.includes('default-proof');
      const call = !context.messages.some(m => m.role === 'toolResult') && valid;
      const reason = call ? 'toolUse' : 'stop';
      const content = call
        ? [{ type: 'toolCall', id: 'local-proof-call', name: 'memory_cards_resolve', arguments: { query: 'DEFAULTFIXTURE' } }]
        : [{ type: 'text', text: valid && toolWorked ? 'HOST_TOOL_AND_SKILL_OK' : 'HOST_TEST_FAILED' }];
      const message = { role: 'assistant', api: model.api, model: model.id, provider: model.provider, content, stopReason: reason,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.now() };
      queueMicrotask(() => stream.push({ type: 'done', reason, message }));
      return stream;
    }
  });
}
`);
  run(path.join(repo, 'bin/memory-cards-ext.mjs'), ['save-decision', '--title', 'DEFAULTFIXTURE',
    '--architecture', 'Golden fixture evidence', '--project-dir', cwd]);
  const events = run(pi, ['--mode', 'json', '--no-session', '--provider', 'mc-fixture', '--model', 'memory-test',
    '--extension', path.join(repo, 'extensions/memory-cards.js'), '--extension', provider, '--skill', fixture, '-p', 'Read DEFAULTFIXTURE']);
  assert.match(events, /HOST_TOOL_AND_SKILL_OK/);
  console.log('Real Pi host preserved native skill visibility and executed the scoped card resolver with a local fixture.');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
