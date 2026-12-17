import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import extension from '../extensions/memory-cards.js';
import { MemoryCardsStore, clearStoreCache } from '../lib/store.mjs';
import { directoryInventory, resolvedInventory, projectIdentity, importApprovedSkills, restoreVerifiedSkill } from '../lib/skill-library.mjs';
import { saveUserArchitectureDecision } from '../lib/architecture-plane.mjs';

function setup(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-runtime-'));
  const root = fs.realpathSync.native(folder);
  t.after(() => { clearStoreCache(); fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}
function makeSkill(root, relative, text) {
  const dir = path.join(root, relative);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: prepare-layout\ndescription: designer alignment rules\n---\n' + text);
  fs.writeFileSync(path.join(dir, 'asset.txt'), text);
  return dir;
}

test('native resolver declines incomplete mandatory transitive dependencies and respects worktree scope', t => {
  const store = new MemoryCardsStore({ homeDir: setup(t) });
  store.upsertCard({ id: 'root', title: 'prepare layout', body: 'Read the layout instructions.' });
  store.upsertCard({ id: 'dep', title: 'unrelated', body: 'x'.repeat(220) });
  store.upsertCard({ id: 'deep', title: 'third', body: 'Required substep', project: 'other' });
  store.linkCards('root', 'dep', 'requires'); store.linkCards('dep', 'deep', 'requires');
  for (const params of [{ budgetBytes: 140 }, { project: 'current' }]) {
    const r = store.resolve('prepare layout', params);
    assert.equal(r.status, 'incomplete');
    assert.deepEqual(r.cards, []);
    assert.ok(r.missing.includes('deep') || r.missing.includes('dep'));
  }
  assert.equal(store.resolve('prepare layout').status, 'matched');
  store.data.links.push({ from: 'dep', to: 'nonexistent', relation: 'requires' });
  assert.equal(store.resolve('prepare layout').status, 'incomplete');
});

test('inventory is read-only, imported identities are collision free, verified restore detects corruption', t => {
  const root = setup(t);
  const homeDir = path.join(root, 'home');
  const store = new MemoryCardsStore({ homeDir });
  const one = makeSkill(root, 'source-1/same', 'Use the green grid.');
  const two = makeSkill(root, 'source-2/same', 'Use the orange grid.');
  const project = projectIdentity(root);
  const inventory = directoryInventory([one, two]);
  const plan = importApprovedSkills(store, project, inventory);
  assert.equal(fs.existsSync(homeDir), false);
  assert.notEqual(plan.skills[0].id, plan.skills[1].id);
  assert.throws(() => importApprovedSkills(store, project, inventory, { allow: ['bad'], apply: true }), /exact/);
  const ids = plan.skills.map(item => item.id);
  importApprovedSkills(store, project, inventory, { allow: ids, apply: true });
  assert.ok(fs.existsSync(path.join(one, 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(two, 'SKILL.md')));
  const oneRestored = restoreVerifiedSkill(store, ids[0], path.join(root, 'restored-1'));
  const twoRestored = restoreVerifiedSkill(store, ids[1], path.join(root, 'restored-2'));
  assert.notEqual(oneRestored.digest, twoRestored.digest);
  assert.equal(fs.readFileSync(path.join(twoRestored.destination, 'asset.txt'), 'utf8'), 'Use the orange grid.');
  assert.throws(() => restoreVerifiedSkill(store, ids[1], twoRestored.destination), /new folder/);
  const vaultPath = path.join(homeDir, 'verified-vault', ids[0].split('/')[1] + '-' + oneRestored.digest);
  fs.writeFileSync(path.join(vaultPath, 'asset.txt'), 'changed');
  assert.throws(() => restoreVerifiedSkill(store, ids[0], path.join(root, 'corrupt')), /integrity/);
});

test('Pi runtime lifecycle leaves all skills intact, imports only approved exact IDs, routes scoped cards and user decisions', async t => {
  const root = setup(t);
  const home = path.join(root, 'state');
  const workspace = path.join(root, 'one/project');
  const other = path.join(root, 'two/project');
  fs.mkdirSync(workspace, { recursive: true }); fs.mkdirSync(other, { recursive: true });
  const skill = makeSkill(root, 'installed/skill', 'Use the green grid.');
  const fake = () => {
    const hooks = {}, tools = {}, commands = {};
    return { hooks, tools, commands, api: { on: (name, cb) => { hooks[name] = cb; },
      registerTool: spec => { tools[spec.name] = spec; },
      registerCommand: (name, spec) => { commands[name] = spec; } } };
  };
  const previous = [process.env.MEMORY_CARDS_PROJECT_DIR, process.env.MEMORY_CARDS_HOME];
  t.after(() => {
    for (const [idx, key] of ['MEMORY_CARDS_PROJECT_DIR', 'MEMORY_CARDS_HOME'].entries()) {
      if (previous[idx] === undefined) delete process.env[key]; else process.env[key] = previous[idx];
    }
  });
  delete process.env.MEMORY_CARDS_PROJECT_DIR;
  const disabled = fake(); extension(disabled.api); assert.deepEqual(Object.keys(disabled.tools), []);
  process.env.MEMORY_CARDS_PROJECT_DIR = workspace;
  process.env.MEMORY_CARDS_HOME = home;
  const { api, hooks, tools, commands } = fake(); extension(api);
  const ctx = { cwd: workspace, ui: { notify() {} } };
  const event = { systemPromptOptions: {
    skills: [
      { name: 'prepare-layout', description: 'designer alignment rules', filePath: path.join(skill, 'SKILL.md'), sourceInfo: { origin: 'package', scope: 'user' } },
      { name: 'gentle-ai-skill-registry', filePath: path.join(root, 'registry', 'SKILL.md') },
      { name: 'manual-only', filePath: path.join(root, 'manual', 'SKILL.md'), disableModelInvocation: true }
    ],
    appendSystemPrompt: '<!-- gentle-pi effective skills begin -->\nNative rules.\n<!-- gentle-pi effective skills end -->'
  } };
  const original = structuredClone(event.systemPromptOptions.skills);
  const resolver = (params, context = ctx) => tools.memory_cards_resolve.execute('call', params, undefined, undefined, context);
  assert.equal((await resolver({ query: 'layout' })).details.status, 'unavailable');
  hooks.before_agent_start(event, ctx); hooks.before_agent_start(event, ctx);
  assert.deepEqual(event.systemPromptOptions.skills, original);
  assert.match(event.systemPromptOptions.appendSystemPrompt, /Native rules/);
  assert.equal((event.systemPromptOptions.appendSystemPrompt.match(/memory-cards eligible/g) || []).length, 1);
  assert.equal(fs.existsSync(home), false);
  const command = commands['memory-cards:registry'].handler;
  const plan = command('preview', ctx);
  assert.equal(plan.skills.filter(item => item.protected).length, 2);
  assert.equal(command('import ' + plan.skills[0].id, ctx).status, 'imported');
  const read = await resolver({ query: 'designer alignment' });
  assert.match(read.content[0].text, /green grid/);
  assert.equal(read.details.status, 'matched');
  assert.equal((await resolver({ query: 'designer alignment' }, { cwd: other })).details.status, 'unavailable');
  const store = new MemoryCardsStore({ homeDir: home });
  const project = projectIdentity(workspace);
  const decision = { title: 'Hexagonal boundaries', architecture: 'Keep the core independent.', project };
  saveUserArchitectureDecision(store, decision);
  assert.throws(() => saveUserArchitectureDecision(store, decision), /revision conflict/);
  const updated = saveUserArchitectureDecision(store, { ...decision, expectedRevision: 1 });
  assert.equal(updated.revision, 2);
  assert.equal((await resolver({ query: 'hexagonal boundaries', plane: 'user_decision' })).details.status, 'matched');
  event.systemPromptOptions.skills = event.systemPromptOptions.skills.slice(1);
  hooks.before_agent_start(event, ctx);
  assert.equal((await resolver({ query: 'designer alignment' })).details.status, 'no_match');
  assert.equal(typeof tools.memory_cards_save_user_decision, 'undefined');
  assert.equal(typeof tools.memory_cards_index_skills, 'undefined');
});

test('host inventory preserves protected and invalid entries without reading disk', () => {
  const item = resolvedInventory([{ name: 'sdd-plan', filePath: path.resolve('absent/SKILL.md') },
    { name: 'invalid', filePath: 'relative/SKILL.md' }]);
  assert.equal(item.length, 1);
  assert.equal(item[0].protected, true);
});

test('store fails closed on concurrent writers and preserves a malformed file', t => {
  const homeDir = setup(t);
  const first = new MemoryCardsStore({ homeDir });
  const stale = new MemoryCardsStore({ homeDir });
  first.upsertCard({ id: 'first', title: 'First', body: 'wins' });
  first.save();
  stale.upsertCard({ id: 'stale', title: 'Stale', body: 'cannot overwrite' });
  assert.throws(() => stale.save(), /changed/);
  assert.ok(new MemoryCardsStore({ homeDir }).getCard('first'));
  const lock = first.dbPath + '.lock';
  fs.writeFileSync(lock, 'held');
  assert.throws(() => first.save(), /busy/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'held');
  fs.unlinkSync(lock);
  fs.writeFileSync(first.dbPath, '{bad');
  assert.throws(() => new MemoryCardsStore({ homeDir }), /keep it intact/);
  assert.equal(fs.readFileSync(first.dbPath, 'utf8'), '{bad');
});

test('same-name approved skills abstain and large procedures retain the original entry point', async t => {
  const root = setup(t);
  const one = makeSkill(root, 'source-one/layout', 'Use the green grid.');
  const two = makeSkill(root, 'source-two/layout', 'Use the orange grid.');
  const longDir = path.join(root, 'long');
  fs.mkdirSync(longDir);
  fs.writeFileSync(path.join(longDir, 'SKILL.md'), '---\nname: full-runbook\ndescription: special recovery runbook\n---\n' + 'step '.repeat(800));
  const inventory = directoryInventory([one, two, longDir]);
  const store = new MemoryCardsStore({ homeDir: path.join(root, 'home') });
  const project = projectIdentity(root);
  const plan = importApprovedSkills(store, project, inventory);
  importApprovedSkills(store, project, inventory, { allow: plan.skills.map(item => item.id), apply: true });
  const ambiguous = store.resolve('prepare layout', { project, abstainAmbiguous: true });
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.candidates.length, 2);
  const fixture = store.resolve('full-runbook', { project }).cards[0];
  assert.equal(fixture.sourceOnly, true);
  assert.equal(fixture.sourcePath, path.join(longDir, 'SKILL.md'));
});
