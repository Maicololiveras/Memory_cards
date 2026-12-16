import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { MemoryCardsStore } from '../lib/store.mjs';
import { indexSkillsDirectory } from '../lib/skill-indexer.mjs';
import {
  saveUserArchitectureDecision,
  bindProjectArchitecture,
  getProjectBrief
} from '../lib/architecture-plane.mjs';
import {
  ingestTechnicalDocs,
  exportKnowledgePack,
  mountKnowledgePack
} from '../lib/doc-ingestor.mjs';
import { buildCatalog } from '../lib/catalog.mjs';
import { runBenchmark } from '../bench/ab-skills-vs-memory-cards.mjs';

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

test('RAG-less Docs Ingestor: Technical/sales docs -> linked cards -> portable WhatsApp agent .mcpack.json', () => {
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

    // Authoring store ingests docs & exports portable pack
    const authorStore = new MemoryCardsStore({ homeDir: path.join(tmp, 'author-mc') });
    const ingested = ingestTechnicalDocs(authorStore, {
      inputPath: docsDir,
      pack: 'whatsapp-soporte-ventas',
      domain: 'ventas'
    });
    assert.equal(ingested.filesProcessed, 2);
    assert.ok(ingested.cardsCreated >= 4);
    assert.ok(ingested.linksCreated >= 2, 'Cross-document concepts should auto-link via DAG');

    const packFile = path.join(tmp, 'whatsapp-soporte-ventas.mcpack.json');
    const exported = exportKnowledgePack(authorStore, 'whatsapp-soporte-ventas', packFile);
    assert.ok(fs.existsSync(packFile));
    assert.ok(exported.cardCount >= 4);

    // Fresh dedicated WhatsApp agent mounts the pack and resolves deterministically with zero RAG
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

test('A/B Benchmark: Vistima 47 KB + 284-file 4-design-skill scenario proves real context savings & accuracy', () => {
  const res = runBenchmark();
  assert.equal(res.fixture.skillsIndexed, 4);
  assert.equal(res.fixture.totalAuxFilesPreserved, 284);
  assert.equal(res.fixture.remainingLooseSkillsInAutoload, 0);
  assert.equal(res.summary.designTop1Accuracy, '4/4');
  assert.equal(res.summary.outOfDomainAbstention, '4/4');
  assert.ok(res.summary.contextSavingsPct >= 60, `Expected >= 60% savings, got ${res.summary.contextSavingsPct}%`);
});

test('CLI end-to-end: save-decision, bind-project, project-brief, catalog', () => {
  const tmp = makeTmpDir();
  const cli = path.resolve(new URL('../bin/memory-cards-ext.mjs', import.meta.url).pathname);
  try {
    const out1 = JSON.parse(
      execFileSync(
        process.execPath,
        [cli, 'save-decision', '--home', tmp, '--title', 'Clean Go CLI', '--architecture', 'Single binary, zero CGO, SQLite FTS5'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(out1.status, 'saved');

    const out2 = JSON.parse(
      execFileSync(
        process.execPath,
        [cli, 'bind-project', '--home', tmp, '--project', 'memory-cards', '--summary', 'Static Go binary + zero-dep Gentle Shell extension', '--requires', out1.id],
        { encoding: 'utf8' }
      )
    );
    assert.equal(out2.status, 'bound');

    const brief = JSON.parse(
      execFileSync(
        process.execPath,
        [cli, 'project-brief', '--home', tmp, '--project', 'memory-cards'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(brief.found, true);

    const cat = JSON.parse(
      execFileSync(process.execPath, [cli, 'catalog', '--home', tmp], { encoding: 'utf8' })
    );
    assert.equal(cat.totals.user_decisions, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
