import fs from 'node:fs';
import path from 'node:path';
import { byteLength, slugify, tokenize } from './store.mjs';

/**
 * Saves a personal user architecture decision ("decisión de persona") so the agent knows:
 * "These are the user's explicit decisions for how projects of this style must be built."
 */
export function saveUserArchitectureDecision(store, input) {
  if (!input || !input.title || !input.architecture) {
    throw new Error('saveUserArchitectureDecision requires title and architecture');
  }
  const style = slugify(input.style || input.title);
  const scoped = /^worktree-[a-f0-9]{32}$/.test(input.project || '');
  const id = input.id || (scoped ? `decision/${input.project}/arch-${style}` : `decision/arch-${style}`);
  const revision = store.getCard(id)?.revision ?? 0;
  if (scoped && revision !== (input.expectedRevision ?? 0)) {
    throw new Error(`Decision revision conflict: expected ${input.expectedRevision ?? 0}, found ${revision}`);
  }

  const lines = [
    `AUTHORITATIVE USER DECISION (owner: user / persona).`,
    `When building or extending projects of style \`${style}\`, follow this architecture by default:`,
    ''
  ];
  if (input.stack && input.stack.length) {
    lines.push(`Stack: ${Array.isArray(input.stack) ? input.stack.join(', ') : input.stack}`);
  }
  lines.push('', String(input.architecture).trim());
  if (input.rules && input.rules.length) {
    lines.push('', 'Mandatory rules:');
    for (const r of input.rules) lines.push(`- ${r}`);
  }
  if (input.avoid && input.avoid.length) {
    lines.push('', 'Avoid:');
    for (const a of input.avoid) lines.push(`- ${a}`);
  }

  const card = store.upsertCard({
    id,
    title: `User Architecture Decision: ${input.title}`,
    plane: 'user_decision',
    kind: 'architecture',
    owner: 'user',
    domain: input.domain || 'architecture',
    project: input.project || '',
    triggers: [
      'arquitectura',
      'architecture',
      'decision',
      style,
      ...(input.triggers || []),
      ...tokenize(input.title),
      ...(Array.isArray(input.stack) ? input.stack : [])
    ],
    tags: ['user-decision', 'architecture', style],
    summary: input.summary || `Personal architecture standard for ${input.title}`,
    body: lines.join('\n')
  });

  store.save();
  return card;
}

/**
 * Binds a specific project directly to its planned architecture (and optionally links
 * it via `requires` to reusable personal architecture decision cards).
 * Allows instant session-start injection without reading or running project code.
 */
export function bindProjectArchitecture(store, input) {
  if (!input || !input.project || !input.summary) {
    throw new Error('bindProjectArchitecture requires project and summary');
  }
  const projectKey = slugify(input.project);
  const cardId = `project/${projectKey}/architecture`;

  const lines = [
    `PLANNED ARCHITECTURE FOR PROJECT \`${input.project}\` (owner: user).`,
    'Do not scan or execute project code just to rediscover this architecture; use this brief as source of truth alongside Gentle Graph (live map) and Engram (episodic memory).',
    '',
    `Summary: ${input.summary}`
  ];
  if (input.style) lines.push(`Style: ${input.style}`);
  if (input.modules && input.modules.length) {
    lines.push('', 'Planned modules / layers:');
    for (const m of input.modules) lines.push(`- ${m}`);
  }
  if (input.decisions && input.decisions.length) {
    lines.push('', 'Key project decisions:');
    for (const d of input.decisions) lines.push(`- ${d}`);
  }

  const card = store.upsertCard({
    id: cardId,
    title: `Project Architecture: ${input.project}`,
    plane: 'user_decision',
    kind: 'architecture',
    owner: 'user',
    domain: 'architecture',
    project: projectKey,
    triggers: [
      input.project,
      projectKey,
      'arquitectura',
      'architecture',
      ...(input.style ? [input.style] : []),
      ...(input.triggers || [])
    ],
    tags: ['project-architecture', 'user-decision', projectKey],
    summary: input.summary,
    body: lines.join('\n')
  });

  // Link to reusable personal decision cards via `requires`
  const linkedDecisions = [];
  for (const depId of input.requiresDecisions || []) {
    if (store.getCard(depId)) {
      store.linkCards(cardId, depId, 'requires');
      linkedDecisions.push(depId);
    }
  }

  store.data.projects[projectKey] = {
    project: input.project,
    projectKey,
    primaryCardId: cardId,
    style: input.style || '',
    summary: input.summary,
    requiresDecisions: linkedDecisions,
    updatedAt: new Date().toISOString()
  };

  store.save();
  return { card, binding: store.data.projects[projectKey] };
}

/**
 * Auto-detects the current project name from a working directory
 * (package.json name -> folder basename) without running any code.
 */
export function detectProjectName(cwd) {
  if (!cwd) return '';
  try {
    const pkgPath = path.join(cwd, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.name) return slugify(pkg.name.replace(/^@[^/]+\//, ''));
    }
  } catch {
    // ignore malformed package.json
  }
  return slugify(path.basename(cwd));
}

/**
 * Returns a compact, budget-capped Project Architecture Brief (<= 2,500 B default)
 * for automatic session-start injection in Gentle Shell.
 */
export function getProjectBrief(store, projectNameOrCwd, options = {}) {
  const budgetBytes = options.budgetBytes ?? 2500;
  const projectKey = options.isCwd ? detectProjectName(projectNameOrCwd) : slugify(projectNameOrCwd);
  if (!projectKey) {
    return { found: false, projectKey: '', usedBytes: 0, brief: '' };
  }

  const binding = store.data.projects[projectKey];
  const projectCards = store.listCards({ plane: 'user_decision', project: projectKey });

  if (!binding && projectCards.length === 0) {
    return { found: false, projectKey, usedBytes: 0, brief: '' };
  }

  const orderedCards = [];
  const seen = new Set();

  if (binding && store.getCard(binding.primaryCardId)) {
    const primary = store.getCard(binding.primaryCardId);
    orderedCards.push(primary);
    seen.add(primary.id);
    for (const edge of store.getOutgoingLinks(primary.id, ['requires'])) {
      const dep = store.getCard(edge.to);
      if (dep && !seen.has(dep.id)) {
        orderedCards.push(dep);
        seen.add(dep.id);
      }
    }
  }

  for (const c of projectCards) {
    if (!seen.has(c.id)) {
      orderedCards.push(c);
      seen.add(c.id);
    }
  }

  const included = [];
  let usedBytes = 0;
  for (const card of orderedCards) {
    const block = store.formatCardForContext(card);
    const sz = byteLength(block);
    if (usedBytes + sz <= budgetBytes) {
      included.push({ id: card.id, title: card.title, bytes: sz, rendered: block });
      usedBytes += sz;
    }
  }

  return {
    found: included.length > 0,
    projectKey,
    usedBytes,
    budgetBytes,
    cards: included.map((c) => ({ id: c.id, title: c.title, bytes: c.bytes })),
    brief: included.map((c) => c.rendered).join('\n\n')
  };
}
