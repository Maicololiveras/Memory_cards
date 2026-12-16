import fs from 'node:fs';
import path from 'node:path';
import { byteLength, slugify, tokenize } from './store.mjs';

const EXECUTABLE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.py', '.sh', '.bash', '.ps1', '.bat', '.cmd', '.go', '.rb'
]);

const DOMAIN_HINTS = [
  { domain: 'design-ui', words: ['ui', 'ux', 'design', 'frontend', 'css', 'tailwind', 'layout', 'typography', 'impeccable', 'web', 'visual', 'component', 'html', 'color'] },
  { domain: 'performance', words: ['perf', 'performance', 'latency', 'startup', 'memory', 'cpu', 'profile', 'bottleneck', 'benchmark', 'ram', 'docker'] },
  { domain: 'architecture', words: ['architecture', 'arquitectura', 'clean', 'hexagonal', 'ddd', 'microservice', 'monorepo', 'pattern', 'layered', 'schema'] },
  { domain: 'security', words: ['security', 'auth', 'owasp', 'xss', 'sqli', 'secret', 'redos', 'audit', 'vulnerability'] },
  { domain: 'testing', words: ['test', 'vitest', 'jest', 'playwright', 'e2e', 'qa', 'coverage'] },
  { domain: 'devops', words: ['docker', 'kubernetes', 'ci', 'cd', 'deploy', 'terraform', 'nginx', 'linux'] }
];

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
        // Hard slice very large single paragraph/code block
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

/**
 * Discovers all skill folders containing SKILL.md inside sourceDirs,
 * preserves all executable scripts/assets in the Memory Cards Vault,
 * indexes each skill into <= 4 KB DAG cards, builds domain index cards,
 * and optionally offloads/removes loose skills from autoload (keeping only `memory-cards`).
 */
export function indexSkillsDirectory(store, options = {}) {
  const sourceDirs = Array.isArray(options.sourceDirs) ? options.sourceDirs : [options.sourceDir].filter(Boolean);
  const vaultRoot = options.vaultDir || path.join(store.homeDir, 'skills-vault');
  const offload = Boolean(options.offload);
  const maxChunkBytes = options.maxChunkBytes || 2600;

  fs.mkdirSync(vaultRoot, { recursive: true });

  const indexedSkills = [];
  const domainGroups = new Map();

  for (const srcDir of sourceDirs) {
    if (!fs.existsSync(srcDir)) continue;
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'memory-cards') continue; // Never offload the single master skill

      const skillDir = path.join(srcDir, entry.name);
      const skillMdPath = path.join(skillDir, 'SKILL.md');
      if (!fs.existsSync(skillMdPath)) continue;

      const rawMd = fs.readFileSync(skillMdPath, 'utf8');
      const originalBytes = byteLength(rawMd);
      const { frontmatter, body } = parseSkillMarkdown(rawMd);

      const skillName = frontmatter.name || entry.name;
      const skillSlug = slugify(skillName);
      const description = frontmatter.description || '';
      const domain = frontmatter.domain || inferDomain(skillName, description, body);

      // Copy entire skill directory to Vault so scripts, code, assets & references stay 100% intact
      const vaultSkillDir = path.join(vaultRoot, skillSlug);
      copyDirRecursive(skillDir, vaultSkillDir);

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

      // Build compact Root Card (always well under 4,000 B)
      const sectionCards = [];
      const rootId = `skill/${skillSlug}`;

      const rootBodyLines = [];
      if (description) rootBodyLines.push(description, '');
      if (chunks.length === 1 && byteLength(chunks[0].content) <= 2200) {
        rootBodyLines.push(chunks[0].content);
      } else {
        rootBodyLines.push('Sections indexed in Memory Cards (resolve by topic or get by ID):');
        chunks.forEach((ch, idx) => {
          const secId = `skill/${skillSlug}/s${idx + 1}-${slugify(ch.heading).slice(0, 28)}`;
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
        sourcePath: skillMdPath
      });

      // Create atomic H2 section cards linked from the root card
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
          sourcePath: skillMdPath
        });
        store.linkCards(rootId, sec.id, 'extends');
        store.linkCards(sec.id, rootId, 'related');
      }

      if (!domainGroups.has(domain)) domainGroups.set(domain, []);
      domainGroups.get(domain).push({
        id: rootId,
        name: skillName,
        description,
        auxCount: auxFiles.length,
        scriptsCount: scripts.length
      });

      // If offload mode is enabled, remove the loose skill from autoload so only `memory-cards` remains
      if (offload) {
        fs.rmSync(skillDir, { recursive: true, force: true });
      }

      indexedSkills.push({
        id: rootId,
        name: skillName,
        domain,
        originalBytes,
        rootCardBytes: rootCard.bytes,
        sectionCardsCount: sectionCards.length,
        auxFilesPreserved: auxFiles.length,
        scriptsDetected: scripts.length,
        vaultPath: vaultSkillDir,
        offloaded: offload
      });
    }
  }

  // Create/update Domain Index Cards (e.g. `domain/design-ui`)
  const domainIndices = [];
  for (const [domain, skills] of domainGroups.entries()) {
    const indexId = `domain/${domain}`;
    const lines = [
      `Domain skill router for \`${domain}\`. Resolve any skill below by ID or topic:`,
      ''
    ];
    for (const s of skills) {
      lines.push(
        `- **${s.name}** (\`${s.id}\`): ${s.description || 'Indexed skill'}${s.auxCount ? ` [${s.auxCount} vault files, ${s.scriptsCount} scripts]` : ''}`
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

  store.save();

  return {
    indexedCount: indexedSkills.length,
    totalOriginalBytes: indexedSkills.reduce((a, s) => a + s.originalBytes, 0),
    totalAuxFilesPreserved: indexedSkills.reduce((a, s) => a + s.auxFilesPreserved, 0),
    totalScriptsDetected: indexedSkills.reduce((a, s) => a + s.scriptsDetected, 0),
    skills: indexedSkills,
    domainIndices,
    vaultRoot
  };
}
