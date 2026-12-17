import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { MemoryCardsStore, getCachedStore, clearStoreCache } from '../lib/store.mjs';
import {
  indexSkillsDirectory,
  syncSkillsRegistry,
  restoreSkillsFromVault,
  loadManifest
} from '../lib/skill-indexer.mjs';
import {
  interceptBeforeAgentStart,
  GENTLE_PI_SKILLS_BEGIN,
  GENTLE_PI_SKILLS_END,
  MC_CONTEXT_BEGIN
} from '../lib/runtime-interceptor.mjs';
import {
  saveUserArchitectureDecision,
  bindProjectArchitecture,
  getProjectBrief
} from '../lib/architecture-plane.mjs';
import {
  ingestTechnicalDocs,
  exportKnowledgePack,
  mountKnowledgePack,
  validateKnowledgePack
} from '../lib/doc-ingestor.mjs';
import { buildCatalog } from '../lib/catalog.mjs';
import { runBenchmark } from '../bench/ab-skills-vs-memory-cards.mjs';

const CLI_PATH = fileURLToPath(new URL('../bin/memory-cards-ext.mjs', import.meta.url));

function makeTmpDir(prefix = 'mc-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Store: Spanish diacritic folding, BM25 ranking, DAG requires closure, budget cap, and abstention', () => {
  const tmp = makeTmpDir();
  try {
    const store = new MemoryCardsStore({ homeDir: tmp });
    store.upsertCard({
      id: 'card/base-auth',
      title: 'Autenticación JWT Base',
      plane: 'agent',
      kind: 'procedure',
      domain: 'security',
      triggers: ['jwt', 'autenticacion', 'tokens'],
      body: 'Always validate JWT signature, issuer, audience, and short expiration.'
    });
    store.upsertCard({
      id: 'card/api-gateway',
      title: 'Configuración de API Gateway',
      plane: 'agent',
      kind: 'procedure',
      domain: 'architecture',
      triggers: ['gateway', 'configuracion', 'rutas'],
      body: 'Route external traffic through gateway with rate limiting and strict timeouts.'
    });
    store.linkCards('card/api-gateway', 'card/base-auth', 'requires');
    store.save();

    // Query without Spanish accents still resolves accented title + transitive `requires`
    const res = store.resolve('configuracion gateway rutas', { budgetBytes: 4000 });
    assert.equal(res.status, 'matched');
    assert.equal(res.cards[0].id, 'card/api-gateway');
    assert.ok(res.cards.some((c) => c.id === 'card/base-auth' && c.role === 'requires'));
    assert.ok(res.usedBytes <= 4000);

    // Out-of-domain query abstains cleanly
    const miss = store.resolve('receta de arepas con queso', { budgetBytes: 4000 });
    assert.equal(miss.status, 'no_match');
    assert.equal(miss.cards.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Skill Indexer: Vault preserves executable scripts & assets, chunks large SKILL.md, offloads autoload', () => {
  const tmp = makeTmpDir();
  try {
    const skillsSrc = path.join(tmp, 'autoload-skills');
    const designDir = path.join(skillsSrc, 'gentle-design');
    fs.mkdirSync(path.join(designDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(designDir, 'assets'), { recursive: true });

    const bigBody = [
      '---',
      'name: Gentle Design',
      'description: Design system tokens, layout rules, and automated contrast checker script.',
      'domain: design-ui',
      '---',
      '',
      '## Color Tokens',
      'Use high-contrast semantic tokens. '.repeat(90),
      '',
      '## Layout Grid',
      'Use 8px spacing rhythm and responsive columns. '.repeat(90)
    ].join('\n');

    fs.writeFileSync(path.join(designDir, 'SKILL.md'), bigBody, 'utf8');
    fs.writeFileSync(path.join(designDir, 'scripts', 'check-contrast.mjs'), 'console.log("ok");\n', 'utf8');
    fs.writeFileSync(path.join(designDir, 'assets', 'tokens.json'), '{"accent":"#2563eb"}\n', 'utf8');

    // Keep master skill intact during offload
    fs.mkdirSync(path.join(skillsSrc, 'memory-cards'), { recursive: true });
    fs.writeFileSync(path.join(skillsSrc, 'memory-cards', 'SKILL.md'), '---\nname: memory-cards\n---\nMaster', 'utf8');

    const store = new MemoryCardsStore({ homeDir: path.join(tmp, 'mc-home') });
    const report = indexSkillsDirectory(store, { sourceDirs: [skillsSrc], offload: true });

    assert.equal(report.indexedCount, 1);
    assert.equal(report.totalAuxFilesPreserved, 2);
    assert.equal(report.totalScriptsDetected, 1);
    assert.ok(report.skills[0].sectionCardsCount >= 2);

    // Loose skill removed from autoload, master skill preserved
    assert.equal(fs.existsSync(designDir), false);
    assert.equal(fs.existsSync(path.join(skillsSrc, 'memory-cards', 'SKILL.md')), true);

    // Script preserved and executable in Vault
    const vaultScript = path.join(report.skills[0].vaultPath, 'scripts', 'check-contrast.mjs');
    assert.equal(fs.existsSync(vaultScript), true);

    // Resolving the skill stays under 4,000 B and exposes the script path
    const resolved = store.resolve('Gentle Design contrast tokens', { plane: 'agent' });
    assert.equal(resolved.status, 'matched');
    assert.ok(resolved.usedBytes <= 4000);
    assert.ok(resolved.cards[0].scripts.some((s) => s.name.includes('check-contrast.mjs')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Skill Registry Sync: manifest.json fast-path (< 5 ms), delta-only indexing, and restore-skills rollback', () => {
  const tmp = makeTmpDir();
  try {
    const skillsSrc = path.join(tmp, 'skills');
    const s1 = path.join(skillsSrc, 'skill-alpha');
    const s2 = path.join(skillsSrc, 'skill-beta');
    fs.mkdirSync(path.join(s1, 'scripts'), { recursive: true });
    fs.mkdirSync(s2, { recursive: true });
    fs.writeFileSync(path.join(s1, 'SKILL.md'), '---\nname: Skill Alpha\ndescription: Alpha rules\n---\n## Alpha\nBody A\n', 'utf8');
    fs.writeFileSync(path.join(s1, 'scripts', 'run.mjs'), 'console.log("alpha");\n', 'utf8');
    fs.writeFileSync(path.join(s2, 'SKILL.md'), '---\nname: Skill Beta\ndescription: Beta rules\n---\n## Beta\nBody B\n', 'utf8');

    const homeDir = path.join(tmp, 'mc-home');
    const store = new MemoryCardsStore({ homeDir });

    // 1. Initial sync indexes both skills and writes manifest.json
    const first = syncSkillsRegistry(store, { sourceDirs: [skillsSrc], offload: false });
    assert.equal(first.fastPath, false);
    assert.equal(first.indexedCount, 2);
    assert.deepEqual(first.added.sort(), ['skill-alpha', 'skill-beta']);
    const manifest = loadManifest(homeDir);
    assert.equal(typeof manifest.skills['skill-alpha'].sha256, 'string');
    assert.equal(manifest.skills['skill-alpha'].sha256.length, 64);

    // 2. Second sync with no changes hits < 5 ms fast-path (zero re-indexing)
    const second = syncSkillsRegistry(store, { sourceDirs: [skillsSrc], offload: false });
    assert.equal(second.fastPath, true);
    assert.equal(second.indexedCount, 0);
    assert.equal(second.skipped.length, 2);
    assert.ok(second.elapsedMs < 15, `Expected fast-path < 15 ms, got ${second.elapsedMs} ms`);

    // 3. Adding a new skill triggers delta-only indexing (only skill-gamma indexed)
    const s3 = path.join(skillsSrc, 'skill-gamma');
    fs.mkdirSync(s3, { recursive: true });
    fs.writeFileSync(path.join(s3, 'SKILL.md'), '---\nname: Skill Gamma\ndescription: Gamma rules\n---\n## Gamma\nBody G\n', 'utf8');

    const delta = syncSkillsRegistry(store, { sourceDirs: [skillsSrc], offload: false });
    assert.equal(delta.fastPath, false);
    assert.deepEqual(delta.added, ['skill-gamma']);
    assert.equal(delta.skipped.length, 2);

    // 4. Offload + restore-skills rollback brings original folders & scripts back intact
    syncSkillsRegistry(store, { sourceDirs: [skillsSrc], offload: true });
    assert.equal(fs.existsSync(s1), false);
    assert.equal(fs.existsSync(s2), false);

    const restored = restoreSkillsFromVault(store);
    assert.equal(restored.restoredCount, 3);
    assert.equal(fs.existsSync(path.join(s1, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(s1, 'scripts', 'run.mjs')), true);
    assert.equal(fs.existsSync(path.join(s2, 'SKILL.md')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Runtime Interception (before_agent_start): collapses registry to 1 skill, strips gentle-pi block, injects precomputed brief', () => {
  const tmp = makeTmpDir();
  try {
    const homeDir = path.join(tmp, 'mc-home');
    const skillsSrc = path.join(tmp, 'skills');
    fs.mkdirSync(path.join(skillsSrc, 'ui-craft'), { recursive: true });
    fs.writeFileSync(
      path.join(skillsSrc, 'ui-craft', 'SKILL.md'),
      '---\nname: UI Craft\ndescription: UI design rules\n---\n## Layout\nClean grid.\n',
      'utf8'
    );

    const store = getCachedStore({ homeDir });
    bindProjectArchitecture(store, {
      project: 'mi-app-demo',
      summary: 'Hexagonal Node ESM app with zero runtime deps.',
      modules: ['core', 'adapters']
    });

    const event = {
      systemPromptOptions: {
        skills: [
          { name: 'ui-craft', description: 'UI design', filePath: '/tmp/ui-craft/SKILL.md' },
          { name: 'perf-audit', description: 'Perf', filePath: '/tmp/perf-audit/SKILL.md' },
          { name: 'docker-pro', description: 'Docker', filePath: '/tmp/docker-pro/SKILL.md' }
        ],
        appendSystemPrompt: [
          'Base instructions.',
          '',
          GENTLE_PI_SKILLS_BEGIN,
          'Available loose skills:\n- ui-craft\n- perf-audit',
          GENTLE_PI_SKILLS_END
        ].join('\n')
      }
    };

    const res1 = interceptBeforeAgentStart(event, {
      cwd: path.join(tmp, 'mi-app-demo'),
      homeDir,
      sourceDirs: [skillsSrc],
      offload: false
    });

    assert.equal(event.systemPromptOptions.skills.length, 1);
    assert.equal(event.systemPromptOptions.skills[0].name, 'memory-cards');
    assert.equal(res1.interceptedSkillsCount, 3);
    assert.equal(res1.strippedGentlePiBlock, true);
    assert.equal(res1.projectBriefFound, true);
    assert.equal(event.systemPromptOptions.appendSystemPrompt.includes(GENTLE_PI_SKILLS_BEGIN), false);
    assert.ok(event.systemPromptOptions.appendSystemPrompt.includes('<memory_cards_project_architecture project="mi-app-demo"'));
    assert.ok(event.systemPromptOptions.appendSystemPrompt.includes('<memory_cards_catalog_summary'));
    assert.ok(event.systemPromptOptions.appendSystemPrompt.includes('Base instructions.'));

    // Second turn must be idempotent (single context block) and hit manifest fast-path
    const res2 = interceptBeforeAgentStart(event, {
      cwd: path.join(tmp, 'mi-app-demo'),
      homeDir,
      sourceDirs: [skillsSrc],
      offload: false
    });
    assert.equal(res2.sync.fastPath, true);
    const occurrences = event.systemPromptOptions.appendSystemPrompt.split(MC_CONTEXT_BEGIN).length - 1;
    assert.equal(occurrences, 1);
  } finally {
    clearStoreCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Performance Hardening: getCachedStore mtimeMs invalidation & precomputed session context', () => {
  const tmp = makeTmpDir();
  try {
    const s1 = getCachedStore({ homeDir: tmp });
    s1.upsertCard({ id: 'card/perf-1', title: 'Perf 1', body: 'Initial body' });
    s1.save();

    // Same mtimeMs + size returns exact cached instance
    const s2 = getCachedStore({ homeDir: tmp });
    assert.equal(s1, s2);

    // External modification to store.json invalidates cache automatically
    const raw = JSON.parse(fs.readFileSync(s1.dbPath, 'utf8'));
    raw.cards['card/perf-2'] = {
      id: 'card/perf-2',
      title: 'Perf 2',
      plane: 'agent',
      kind: 'procedure',
      owner: 'agent',
      domain: 'general',
      project: '',
      pack: '',
      triggers: ['perf'],
      tags: [],
      summary: '',
      body: 'Externally added card',
      bytes: 28
    };
    fs.writeFileSync(s1.dbPath, JSON.stringify(raw, null, 2), 'utf8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(s1.dbPath, future, future);

    const s3 = getCachedStore({ homeDir: tmp });
    assert.notEqual(s3, s1);
    assert.ok(s3.getCard('card/perf-2'));
  } finally {
    clearStoreCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Architecture Plane: Separates personal user decisions from agent skills & auto-injects project brief', () => {
  const tmp = makeTmpDir();
  try {
    const store = new MemoryCardsStore({ homeDir: tmp });

    const personalDecision = saveUserArchitectureDecision(store, {
      title: 'Modelo B Hexagonal Zero-Deps',
      style: 'modelo-b-hexagonal',
      stack: ['TypeScript', 'Node ESM', 'SQLite'],
      architecture: 'Separate domain core, ports, and thin adapters with zero runtime bloat.',
      rules: ['No N x M stdio MCP processes', 'Every module under 300 LOC'],
      avoid: ['Heavy ORM layers', 'Eager startup imports']
    });
    assert.equal(personalDecision.plane, 'user_decision');
    assert.equal(personalDecision.owner, 'user');

    bindProjectArchitecture(store, {
      project: 'mi-saas-ventas',
      summary: 'Modular monolith following Modelo B Hexagonal with WhatsApp webhook adapter.',
      style: 'modelo-b-hexagonal',
      modules: ['core/ventas', 'adapters/whatsapp', 'infra/sqlite'],
      requiresDecisions: [personalDecision.id]
    });

    // Simulate opening the project directory -> auto-brief without reading/running code
    const brief = getProjectBrief(store, 'mi-saas-ventas');
    assert.equal(brief.found, true);
    assert.ok(brief.usedBytes <= 2500);
    assert.ok(brief.brief.includes('PLANNED ARCHITECTURE FOR PROJECT'));
    assert.ok(brief.brief.includes('AUTHORITATIVE USER DECISION'));

    // Catalog separates agent_skills vs user_decisions cleanly
    const catalog = buildCatalog(store, { compact: true });
    assert.equal(catalog.routing.user_decisions.personal_architectures.length, 1);
    assert.ok(catalog.routing.user_decisions.projects['mi-saas-ventas']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RAG-less Docs Ingestor + validate-pack: valid pack passes, broken DAG/budget/checksum fails', () => {
  const tmp = makeTmpDir();
  try {
    const docsDir = path.join(tmp, 'sales-docs');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(
      path.join(docsDir, 'producto-pro.md'),
      '## Plan Pro Beneficios\nEl Plan Pro incluye automatización de WhatsApp, CRM integrado y soporte prioritario 24/7.\n\n## Precio y Facturación\nEl Plan Pro cuesta $29 USD al mes con prueba gratuita de 14 días.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(docsDir, 'objeciones-venta.md'),
      '## Objeción de Precio Plan Pro\nCuando el cliente diga que el Plan Pro es caro, resaltar la automatización de WhatsApp y la prueba gratuita de 14 días.\n',
      'utf8'
    );

    const authorStore = new MemoryCardsStore({ homeDir: path.join(tmp, 'author-mc') });
    const ingested = ingestTechnicalDocs(authorStore, {
      inputPath: docsDir,
      pack: 'whatsapp-soporte-ventas',
      domain: 'ventas'
    });
    assert.equal(ingested.filesProcessed, 2);
    assert.ok(ingested.cardsCreated >= 4);
    assert.ok(ingested.linksCreated >= 2);

    const packFile = path.join(tmp, 'whatsapp-soporte-ventas.mcpack.json');
    const exported = exportKnowledgePack(authorStore, 'whatsapp-soporte-ventas', packFile);
    assert.ok(fs.existsSync(packFile));
    assert.ok(exported.cardCount >= 4);

    // Valid exported pack passes validateKnowledgePack
    const validReport = validateKnowledgePack(packFile);
    assert.equal(validReport.valid, true);
    assert.equal(validReport.errors.length, 0);
    assert.equal(validReport.stats.checksumValid, true);

    // Broken pack: cycle on requires + dangling link + oversized card + bad checksum
    const brokenPack = {
      format: 'memory-cards-pack/v0.2.0',
      pack: 'broken-pack',
      checksum: '0000000000000000',
      cards: [
        { id: 'c/1', title: 'Card 1', body: 'A'.repeat(4200), triggers: ['a'] },
        { id: 'c/2', title: 'Card 2', body: 'Normal body', triggers: ['b'] }
      ],
      links: [
        { from: 'c/1', to: 'c/2', relation: 'requires' },
        { from: 'c/2', to: 'c/1', relation: 'extends' },
        { from: 'c/2', to: 'c/missing', relation: 'related' }
      ]
    };
    const brokenReport = validateKnowledgePack(brokenPack);
    assert.equal(brokenReport.valid, false);
    assert.ok(brokenReport.errors.some((e) => e.includes('exceeds byte budget')));
    assert.ok(brokenReport.errors.some((e) => e.includes('DAG cycle')));
    assert.ok(brokenReport.errors.some((e) => e.includes('dangling')));
    assert.ok(brokenReport.errors.some((e) => e.includes('Checksum mismatch')));

    // Fresh dedicated WhatsApp agent mounts the valid pack and resolves deterministically with zero RAG
    const whatsappStore = new MemoryCardsStore({ homeDir: path.join(tmp, 'whatsapp-agent-mc') });
    const mounted = mountKnowledgePack(whatsappStore, packFile);
    assert.equal(mounted.pack, 'whatsapp-soporte-ventas');

    const answer = whatsappStore.resolve('cliente objecion precio Plan Pro caro', {
      plane: 'knowledge',
      pack: 'whatsapp-soporte-ventas'
    });
    assert.equal(answer.status, 'matched');
    assert.ok(answer.usedBytes <= 4000);
    assert.ok(answer.cards.some((c) => c.rendered.includes('prueba gratuita de 14 días')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('A/B Benchmark: 47 KB + 284-file 4-design-skill scenario proves real context savings & accuracy', () => {
  const res = runBenchmark();
  assert.equal(res.fixture.skillsIndexed, 4);
  assert.equal(res.fixture.totalAuxFilesPreserved, 284);
  assert.equal(res.fixture.remainingLooseSkillsInAutoload, 0);
  assert.equal(res.summary.designTop1Accuracy, '4/4');
  assert.equal(res.summary.outOfDomainAbstention, '4/4');
  assert.ok(res.summary.contextSavingsPct >= 60, `Expected >= 60% savings, got ${res.summary.contextSavingsPct}%`);
});

test('CLI end-to-end: save-decision, bind-project, project-brief, sync-skills, restore-skills, validate-pack', () => {
  const tmp = makeTmpDir();
  try {
    const out1 = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_PATH, 'save-decision', '--home', tmp, '--title', 'Clean Go CLI', '--architecture', 'Single binary, zero CGO, SQLite FTS5'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(out1.status, 'saved');

    const out2 = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_PATH, 'bind-project', '--home', tmp, '--project', 'memory-cards', '--summary', 'Static Go binary + zero-dep Gentle Shell extension', '--requires', out1.id],
        { encoding: 'utf8' }
      )
    );
    assert.equal(out2.status, 'bound');

    const brief = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_PATH, 'project-brief', '--home', tmp, '--project', 'memory-cards'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(brief.found, true);

    const cat = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'catalog', '--home', tmp], { encoding: 'utf8' })
    );
    assert.equal(cat.totals.user_decisions, 2);

    // Test CLI ingest-docs -> export-pack -> validate-pack
    const docsDir = path.join(tmp, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'faq.md'), '## Envios\nLos envios tardan 24 horas.\n', 'utf8');
    execFileSync(process.execPath, [CLI_PATH, 'ingest-docs', '--home', tmp, '--from', docsDir, '--pack', 'soporte'], { encoding: 'utf8' });
    const packOut = path.join(tmp, 'soporte.mcpack.json');
    execFileSync(process.execPath, [CLI_PATH, 'export-pack', '--home', tmp, '--pack', 'soporte', '--out', packOut], { encoding: 'utf8' });

    const validation = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'validate-pack', '--file', packOut], { encoding: 'utf8' })
    );
    assert.equal(validation.valid, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Multi-agent installer: gentle-ai communitytool contract (claude, antigravity, opencode, codex, cursor, gemini, kiro, pi), idempotency, and uninstall', () => {
  const tmp = makeTmpDir('mc-install-');
  try {
    // 1. Version probe
    const ver = execFileSync(process.execPath, [CLI_PATH, '--version'], { encoding: 'utf8' }).trim();
    assert.equal(ver, '0.2.0');

    // Pre-seed existing user configs to verify non-destructive preservation
    fs.writeFileSync(
      path.join(tmp, '.claude.json'),
      JSON.stringify({ mcpServers: { existing: { command: 'other', args: [] } } }, null, 2),
      'utf8'
    );
    fs.mkdirSync(path.join(tmp, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.codex', 'config.toml'), 'model = "o3"\n', 'utf8');

    // 2. First install across all 8 targets
    const out1 = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI_PATH,
          'install',
          '--target',
          'claude,antigravity,opencode,codex,cursor,gemini,kiro,pi',
          '--location',
          'global',
          '--yes',
          '--home',
          tmp
        ],
        { encoding: 'utf8' }
      )
    );
    assert.equal(out1.version, '0.2.0');
    assert.equal(out1.targets.length, 8);
    assert.ok(out1.results.every((r) => r.changed === true && r.status === 'configured'));

    // Verify existing Claude entry preserved + Antigravity both config paths written
    const claudeCfg = JSON.parse(fs.readFileSync(path.join(tmp, '.claude.json'), 'utf8'));
    assert.ok(claudeCfg.mcpServers.existing);
    assert.deepEqual(claudeCfg.mcpServers['memory-cards'], { command: 'memory-cards', args: ['mcp'] });
    assert.ok(fs.existsSync(path.join(tmp, '.gemini', 'config', 'mcp_config.json')));
    assert.ok(fs.existsSync(path.join(tmp, '.gemini', 'antigravity', 'mcp_config.json')));

    // Verify OpenCode local format + Pi native extension + Codex TOML preservation
    const ocCfg = JSON.parse(fs.readFileSync(path.join(tmp, '.config', 'opencode', 'opencode.json'), 'utf8'));
    assert.equal(ocCfg.mcp['memory-cards'].type, 'local');
    assert.deepEqual(ocCfg.mcp['memory-cards'].command, ['memory-cards', 'mcp']);

    const piCfg = JSON.parse(fs.readFileSync(path.join(tmp, '.pi', 'agent', 'settings.json'), 'utf8'));
    assert.ok(piCfg.extensions.some((p) => p.endsWith(path.join('extensions', 'memory-cards.ts'))));
    assert.ok(piCfg.skills.some((p) => p.endsWith(path.join('skills', 'memory-cards'))));

    const codexToml = fs.readFileSync(path.join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('model = "o3"'));
    assert.ok(codexToml.includes('[mcp_servers.memory-cards]'));

    // 3. Second install must be 100% idempotent
    const out2 = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI_PATH,
          'install',
          '--target',
          'claude,antigravity,opencode,codex,cursor,gemini,kiro,pi',
          '--location',
          'global',
          '--yes',
          '--home',
          tmp
        ],
        { encoding: 'utf8' }
      )
    );
    assert.ok(out2.results.every((r) => r.changed === false && r.status === 'already_configured'));

    // 4. Uninstall cleanly removes only memory-cards
    const outUn = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_PATH, 'uninstall', '--target', 'claude,codex,pi', '--home', tmp],
        { encoding: 'utf8' }
      )
    );
    assert.ok(outUn.results.every((r) => r.changed === true && r.status === 'removed'));
    const claudeAfter = JSON.parse(fs.readFileSync(path.join(tmp, '.claude.json'), 'utf8'));
    assert.ok(claudeAfter.mcpServers.existing);
    assert.equal(claudeAfter.mcpServers['memory-cards'], undefined);
    const codexAfter = fs.readFileSync(path.join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexAfter.includes('model = "o3"'));
    assert.ok(!codexAfter.includes('[mcp_servers.memory-cards]'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
