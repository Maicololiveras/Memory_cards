import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { byteLength, slugify, tokenize } from './store.mjs';

const EXECUTABLE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.py', '.sh', '.bash', '.ps1', '.bat', '.cmd', '.go', '.rb'
]);

const SKIP_SKILL_NAMES = new Set(['memory-cards', '_shared', 'skill-registry', 'gentle-ai-skill-registry']);

const DOMAIN_HINTS = [
  { domain: 'design-ui', words: ['ui', 'ux', 'design', 'frontend', 'css', 'tailwind', 'layout', 'typography', 'impeccable', 'web', 'visual', 'component', 'html', 'color'] },
  { domain: 'performance', words: ['perf', 'performance', 'latency', 'startup', 'memory', 'cpu', 'profile', 'bottleneck', 'benchmark', 'ram', 'docker'] },
  { domain: 'architecture', words: ['architecture', 'arquitectura', 'clean', 'hexagonal', 'ddd', 'microservice', 'monorepo', 'pattern', 'layered', 'schema'] },
  { domain: 'security', words: ['security', 'auth', 'owasp', 'xss', 'sqli', 'secret', 'redos', 'audit', 'vulnerability'] },
  { domain: 'testing', words: ['test', 'vitest', 'jest', 'playwright', 'e2e', 'qa', 'coverage'] },
  { domain: 'devops', words: ['docker', 'kubernetes', 'ci', 'cd', 'deploy', 'terraform', 'nginx', 'linux'] }
];

// In-memory manifest cache keyed by manifestPath + stat signature for < 5 ms fast-path
const _manifestCache = new Map();

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function statSig(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

export function getDefaultSkillRoots(cwd = process.cwd()) {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gentle-shell', 'skills'),
    path.join(home, '.agents', 'skills'),
    path.join(home, '.claude', 'skills'),
    cwd ? path.join(cwd, 'skills') : null,
    cwd ? path.join(cwd, '.agents', 'skills') : null,
    cwd ? path.join(cwd, '.claude', 'skills') : null
  ].filter(Boolean);
  return [...new Set(candidates.map((p) => path.resolve(p)))].filter((p) => fs.existsSync(p));
}

export function loadManifest(homeDir) {
  const manifestPath = path.resolve(path.join(homeDir, 'manifest.json'));
  const sig = statSig(manifestPath);
  const cached = _manifestCache.get(manifestPath);
  if (cached && cached.sig === sig) {
    return cached.data;
  }
  let data = { schemaVersion: '0.2.0', updatedAt: null, skills: {} };
  if (sig !== 'missing') {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      data = {
        schemaVersion: '0.2.0',
        updatedAt: parsed.updatedAt || null,
        skills: parsed.skills && typeof parsed.skills === 'object' ? parsed.skills : {}
      };
    } catch {
      // ignore corrupted manifest and rebuild cleanly
    }
  }
  _manifestCache.set(manifestPath, { sig, data });
  return data;
}

export function saveManifest(homeDir, manifest) {
  const manifestPath = path.resolve(path.join(homeDir, 'manifest.json'));
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  manifest.updatedAt = new Date().toISOString();
  const tmp = `${manifestPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tmp, manifestPath);
  _manifestCache.set(manifestPath, { sig: statSig(manifestPath), data: manifest });
  return manifestPath;
}

/**
 * Parses YAML frontmatter (name, description, triggers, domain) from a SKILL.md string
 * using zero external dependencies.
 */
export function parseSkillMarkdown(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  let frontmatter = {};
  let body = text;

  const fmMatch = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (fmMatch) {
    const fmLines = fmMatch[1].split('\n');
    for (const line of fmLines) {
      const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (m) {
        const key = m[1].trim().toLowerCase();
        let val = m[2].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        frontmatter[key] = val;
      }
    }
    body = fmMatch[2].trim();
  }
  return { frontmatter, body };
}

/**
 * Splits markdown content by `## ` headings and enforces a strict byte cap per chunk
 * so every generated card fits safely inside Memory Cards' 4,000 B resolution budget.
 */
export function chunkMarkdownByH2(markdown, maxChunkBytes = 3000) {
  const lines = String(markdown || '').split('\n');
  const sections = [];
  let currentHeading = 'Overview';
  let currentLines = [];

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      if (currentLines.join('\n').trim()) {
        sections.push({ heading: currentHeading, content: currentLines.join('\n').trim() });
      }
      currentHeading = h2[1].trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.join('\n').trim()) {
    sections.push({ heading: currentHeading, content: currentLines.join('\n').trim() });
  }

  // Sub-split any oversized section along paragraph boundaries
  const bounded = [];
  for (const sec of sections) {
    if (byteLength(sec.content) <= maxChunkBytes) {
      bounded.push(sec);
      continue;
    }
    const paragraphs = sec.content.split(/\n{2,}/);
    let partIdx = 1;
    let acc = '';
    for (const para of paragraphs) {
      const candidate = acc ? `${acc}\n\n${para}` : para;
      if (byteLength(candidate) > maxChunkBytes && acc) {
        bounded.push({
          heading: `${sec.heading} (Part ${partIdx++})`,
          content: acc.trim()
        });
        acc = para;
      } else if (byteLength(para) > maxChunkBytes) {
        let remaining = para;
        while (byteLength(remaining) > maxChunkBytes) {
          let cut = Math.floor(maxChunkBytes * 0.85);
          const nl = remaining.lastIndexOf('\n', cut);
          if (nl > cut * 0.5) cut = nl;
          bounded.push({
            heading: `${sec.heading} (Part ${partIdx++})`,
            content: remaining.slice(0, cut).trim()
          });
          remaining = remaining.slice(cut).trim();
        }
        acc = remaining;
      } else {
        acc = candidate;
      }
    }
    if (acc.trim()) {
      bounded.push({
        heading: partIdx > 1 ? `${sec.heading} (Part ${partIdx})` : sec.heading,
        content: acc.trim()
      });
    }
  }

  return bounded;
}

function inferDomain(name, description, body) {
  const haystack = new Set(tokenize(`${name} ${description} ${body.slice(0, 600)}`));
  let best = 'general';
  let bestHits = 0;
  for (const hint of DOMAIN_HINTS) {
    let hits = 0;
    for (const w of hint.words) {
      if (haystack.has(w)) hits++;
    }
    if (hits > bestHits) {
      bestHits = hits;
      best = hint.domain;
    }
  }
  return best;
}

function walkFiles(dir, baseDir = dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, baseDir));
    } else if (entry.isFile()) {
      results.push({
        rel: path.relative(baseDir, full),
        abs: full
      });
    }
  }
  return results;
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function discoverSkillCandidates(sourceDirs) {
  const discovered = [];
  for (const srcDir of sourceDirs) {
    if (!srcDir || !fs.existsSync(srcDir)) continue;
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (SKIP_SKILL_NAMES.has(entry.name) || entry.name.startsWith('sdd-')) continue;
      const skillDir = path.resolve(path.join(srcDir, entry.name));
      const skillMdPath = path.join(skillDir, 'SKILL.md');
      try {
        const st = fs.statSync(skillMdPath);
        if (!st.isFile()) continue;
        discovered.push({
          entryName: entry.name,
          skillDir,
          skillMdPath,
          mtimeMs: st.mtimeMs,
          size: st.size
        });
      } catch {
        // SKILL.md does not exist in this folder
      }
    }
  }
  return discovered;
}

function indexSingleSkill(store, candidate, vaultRoot, maxChunkBytes, offload) {
  const rawMd = fs.readFileSync(candidate.skillMdPath, 'utf8');
  const sha256 = sha256Text(rawMd);
  const originalBytes = byteLength(rawMd);
  const { frontmatter, body } = parseSkillMarkdown(rawMd);

  const skillName = frontmatter.name || candidate.entryName;
  const skillSlug = slugify(skillName);
  const description = frontmatter.description || '';
  const domain = frontmatter.domain || inferDomain(skillName, description, body);

  // Copy entire skill directory to Vault so scripts, code, assets & references stay 100% intact
  const vaultSkillDir = path.join(vaultRoot, skillSlug);
  copyDirRecursive(candidate.skillDir, vaultSkillDir);

  // Inventory all auxiliary files and executable scripts in the Vault
  const allVaultFiles = walkFiles(vaultSkillDir);
  const auxFiles = allVaultFiles.filter((f) => f.rel.toLowerCase() !== 'skill.md');
  const scripts = auxFiles
    .filter((f) => EXECUTABLE_EXTS.has(path.extname(f.rel).toLowerCase()))
    .map((f) => ({
      name: f.rel.replace(/\\/g, '/'),
      path: f.abs
    }));

  const chunks = chunkMarkdownByH2(body, maxChunkBytes);
  const triggers = [
    skillName,
    skillSlug,
    domain,
    ...tokenize(description).slice(0, 12)
  ];

  // Clean up any stale section cards for this skill before upserting
  const rootId = `skill/${skillSlug}`;
  for (const existing of store.listCards({ plane: 'agent', kind: 'skill_section' })) {
    if (existing.id.startsWith(`${rootId}/`)) {
      store.deleteCard(existing.id);
    }
  }

  const sectionCards = [];
  const rootBodyLines = [];
  if (description) rootBodyLines.push(description, '');
  if (chunks.length === 1 && byteLength(chunks[0].content) <= 2200) {
    rootBodyLines.push(chunks[0].content);
  } else {
    rootBodyLines.push('Sections indexed in Memory Cards (resolve by topic or get by ID):');
    chunks.forEach((ch, idx) => {
      const secId = `${rootId}/s${idx + 1}-${slugify(ch.heading).slice(0, 28)}`;
      rootBodyLines.push(`- \`${secId}\`: ${ch.heading}`);
      sectionCards.push({ id: secId, heading: ch.heading, content: ch.content });
    });
  }

  if (auxFiles.length > 0) {
    rootBodyLines.push(
      '',
      `Vault resources (${auxFiles.length} auxiliary files preserved intact at \`${vaultSkillDir}\`):`
    );
    if (scripts.length > 0) {
      rootBodyLines.push('Executable scripts (invoke directly when needed):');
      for (const sc of scripts.slice(0, 12)) {
        rootBodyLines.push(`- \`${sc.name}\` -> \`${sc.path}\``);
      }
      if (scripts.length > 12) {
        rootBodyLines.push(`- ...and ${scripts.length - 12} more scripts in vault.`);
      }
    } else {
      rootBodyLines.push(`- Reference/asset files available in \`${vaultSkillDir}\` on demand.`);
    }
  }

  const rootCard = store.upsertCard({
    id: rootId,
    title: `Skill: ${skillName}`,
    plane: 'agent',
    kind: 'skill',
    owner: 'agent',
    domain,
    triggers,
    tags: ['indexed-skill', domain],
    summary: description,
    body: rootBodyLines.join('\n'),
    vaultPath: vaultSkillDir,
    scripts,
    sourcePath: candidate.skillMdPath
  });

  const cardIds = [rootId];
  for (const sec of sectionCards) {
    store.upsertCard({
      id: sec.id,
      title: `${skillName} — ${sec.heading}`,
      plane: 'agent',
      kind: 'skill_section',
      owner: 'agent',
      domain,
      triggers: [skillName, skillSlug, ...tokenize(sec.heading)],
      tags: ['skill-section', domain, skillSlug],
      body: sec.content,
      vaultPath: vaultSkillDir,
      scripts: scripts.slice(0, 5),
      sourcePath: candidate.skillMdPath
    });
    store.linkCards(rootId, sec.id, 'extends');
    store.linkCards(sec.id, rootId, 'related');
    cardIds.push(sec.id);
  }

  if (offload) {
    fs.rmSync(candidate.skillDir, { recursive: true, force: true });
  }

  return {
    summary: {
      id: rootId,
      slug: skillSlug,
      name: skillName,
      domain,
      originalBytes,
      rootCardBytes: rootCard.bytes,
      sectionCardsCount: sectionCards.length,
      auxFilesPreserved: auxFiles.length,
      scriptsDetected: scripts.length,
      vaultPath: vaultSkillDir,
      offloaded: offload
    },
    manifestEntry: {
      id: rootId,
      slug: skillSlug,
      name: skillName,
      domain,
      originalDir: candidate.skillDir,
      skillMdPath: candidate.skillMdPath,
      vaultPath: vaultSkillDir,
      mtimeMs: candidate.mtimeMs,
      size: candidate.size,
      sha256,
      auxFilesPreserved: auxFiles.length,
      scriptsDetected: scripts.length,
      cardIds,
      offloaded: offload,
      indexedAt: new Date().toISOString()
    }
  };
}

function rebuildDomainIndices(store) {
  const domainGroups = new Map();
  for (const card of store.listCards({ plane: 'agent', kind: 'skill' })) {
    const domain = card.domain || 'general';
    if (!domainGroups.has(domain)) domainGroups.set(domain, []);
    domainGroups.get(domain).push({
      id: card.id,
      name: card.title.replace(/^Skill:\s*/, ''),
      description: card.summary || '',
      scriptsCount: card.scripts?.length || 0
    });
  }

  const domainIndices = [];
  for (const [domain, skills] of domainGroups.entries()) {
    const indexId = `domain/${domain}`;
    const lines = [
      `Domain skill router for \`${domain}\`. Resolve any skill below by ID or topic:`,
      ''
    ];
    for (const s of skills) {
      lines.push(
        `- **${s.name}** (\`${s.id}\`): ${s.description || 'Indexed skill'}${s.scriptsCount ? ` [${s.scriptsCount} scripts]` : ''}`
      );
    }
    const idxCard = store.upsertCard({
      id: indexId,
      title: `Domain Index: ${domain}`,
      plane: 'agent',
      kind: 'skill_index',
      owner: 'agent',
      domain,
      triggers: [domain, ...domain.split('-'), 'skills', 'indice', 'index', ...skills.map((s) => s.name)],
      tags: ['domain-index', domain],
      body: lines.join('\n')
    });
    for (const s of skills) {
      store.linkCards(indexId, s.id, 'related');
    }
    domainIndices.push({ id: indexId, domain, skillsCount: skills.length, bytes: idxCard.bytes });
  }
  return domainIndices;
}

/**
 * Delta-only Skill Registry Sync with manifest.json (sha256 + mtimeMs + size).
 * Fast-path (< 5 ms): when no skill was added or modified on disk, skips hashing,
 * parsing, Vault copying, and store writes completely.
 */
export function syncSkillsRegistry(store, options = {}) {
  const t0 = performance.now();
  const sourceDirs = Array.isArray(options.sourceDirs)
    ? options.sourceDirs
    : options.sourceDir
      ? [options.sourceDir]
      : getDefaultSkillRoots(options.cwd);
  const vaultRoot = options.vaultDir || path.join(store.homeDir, 'skills-vault');
  const offload = Boolean(options.offload);
  const force = Boolean(options.force);
  const maxChunkBytes = options.maxChunkBytes || 2600;

  const manifest = loadManifest(store.homeDir);
  const discovered = discoverSkillCandidates(sourceDirs);

  // Build lookup by originalDir for O(1) stat comparison
  const byOriginalDir = new Map();
  for (const entry of Object.values(manifest.skills)) {
    if (entry.originalDir) byOriginalDir.set(path.resolve(entry.originalDir), entry);
  }

  const toProcess = [];
  const skipped = [];
  let manifestDirty = false;

  for (const cand of discovered) {
    const existing = byOriginalDir.get(cand.skillDir);
    if (
      !force &&
      existing &&
      existing.mtimeMs === cand.mtimeMs &&
      existing.size === cand.size &&
      store.getCard(existing.id) &&
      (!offload || existing.offloaded)
    ) {
      skipped.push(existing.slug);
      continue;
    }

    // Stat changed or new skill: verify sha256 before re-indexing if existing
    if (!force && existing && store.getCard(existing.id) && (!offload || existing.offloaded)) {
      const currentSha = sha256Text(fs.readFileSync(cand.skillMdPath, 'utf8'));
      if (currentSha === existing.sha256) {
        existing.mtimeMs = cand.mtimeMs;
        existing.size = cand.size;
        manifestDirty = true;
        skipped.push(existing.slug);
        continue;
      }
    }

    toProcess.push({ candidate: cand, isUpdate: Boolean(existing) });
  }

  // Fast-path exit when nothing changed on disk
  if (toProcess.length === 0) {
    if (manifestDirty) saveManifest(store.homeDir, manifest);
    return {
      fastPath: true,
      elapsedMs: Number((performance.now() - t0).toFixed(3)),
      added: [],
      updated: [],
      skipped,
      indexedCount: 0,
      totalOriginalBytes: 0,
      totalAuxFilesPreserved: 0,
      totalScriptsDetected: 0,
      skills: [],
      domainIndices: [],
      vaultRoot
    };
  }

  fs.mkdirSync(vaultRoot, { recursive: true });
  const added = [];
  const updated = [];
  const indexedSkills = [];

  for (const item of toProcess) {
    const { summary, manifestEntry } = indexSingleSkill(
      store,
      item.candidate,
      vaultRoot,
      maxChunkBytes,
      offload
    );
    manifest.skills[manifestEntry.slug] = manifestEntry;
    indexedSkills.push(summary);
    if (item.isUpdate) updated.push(manifestEntry.slug);
    else added.push(manifestEntry.slug);
  }

  const domainIndices = rebuildDomainIndices(store);
  store.save();
  saveManifest(store.homeDir, manifest);

  return {
    fastPath: false,
    elapsedMs: Number((performance.now() - t0).toFixed(3)),
    added,
    updated,
    skipped,
    indexedCount: indexedSkills.length,
    totalOriginalBytes: indexedSkills.reduce((a, s) => a + s.originalBytes, 0),
    totalAuxFilesPreserved: indexedSkills.reduce((a, s) => a + s.auxFilesPreserved, 0),
    totalScriptsDetected: indexedSkills.reduce((a, s) => a + s.scriptsDetected, 0),
    skills: indexedSkills,
    domainIndices,
    vaultRoot
  };
}

/**
 * Full-compatibility entry point (now backed by manifest.json + delta sync).
 */
export function indexSkillsDirectory(store, options = {}) {
  return syncSkillsRegistry(store, { ...options, force: options.force ?? false });
}

/**
 * Rollback command: restores offloaded skills from ~/.memory-cards/skills-vault/<slug>/
 * back to their original autoload directories (or a custom targetDir).
 */
export function restoreSkillsFromVault(store, options = {}) {
  const manifest = loadManifest(store.homeDir);
  const filterSlug = options.skill ? slugify(options.skill) : null;
  const targetDir = options.targetDir ? path.resolve(options.targetDir) : null;

  const restored = [];
  const skipped = [];

  for (const [slug, entry] of Object.entries(manifest.skills)) {
    if (filterSlug && slug !== filterSlug) continue;
    if (!entry.vaultPath || !fs.existsSync(entry.vaultPath)) {
      skipped.push({ slug, reason: 'vault_missing' });
      continue;
    }
    const destDir = targetDir ? path.join(targetDir, slug) : entry.originalDir;
    if (!destDir) {
      skipped.push({ slug, reason: 'no_destination' });
      continue;
    }
    copyDirRecursive(entry.vaultPath, destDir);
    entry.offloaded = false;
    try {
      const st = fs.statSync(path.join(destDir, 'SKILL.md'));
      entry.mtimeMs = st.mtimeMs;
      entry.size = st.size;
    } catch {
      // ignore
    }
    restored.push({ slug, name: entry.name, restoredTo: destDir, vaultPath: entry.vaultPath });
  }

  if (restored.length > 0) {
    saveManifest(store.homeDir, manifest);
  }

  return {
    restoredCount: restored.length,
    restored,
    skipped
  };
}
