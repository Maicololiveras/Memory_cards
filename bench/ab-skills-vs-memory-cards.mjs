import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MemoryCardsStore, byteLength } from '../lib/store.mjs';
import { indexSkillsDirectory } from '../lib/skill-indexer.mjs';
import { buildCatalog } from '../lib/catalog.mjs';

/**
 * Reproducible A/B Benchmark: Direct Skills vs. Memory Cards v0.2.0
 * Replicates the exact 4-design-skill footprint (~47 KB SKILL.md + 284 auxiliary files):
 * - Impeccable: 12,833 B + 68 auxiliary files (including executable scripts)
 * - Modern Web Guidance: 9,039 B + 215 auxiliary files
 * - Gemini Frontend Design: 16,227 B + 0 auxiliary files
 * - Frontend Design: 9,390 B + 1 auxiliary file
 */

function padToBytes(baseText, targetBytes, fillerTopic) {
  let out = baseText;
  let i = 1;
  while (byteLength(out) < targetBytes) {
    out += `\n- Rule ${i++} (${fillerTopic}): keep contrast >= 4.5:1, consistent spacing scale, responsive breakpoints, and zero layout shift.\n`;
  }
  return Buffer.from(out, 'utf8').subarray(0, targetBytes).toString('utf8');
}

function createFixture(rootDir) {
  const skillsDir = path.join(rootDir, 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });

  const specs = [
    {
      dir: 'impeccable',
      name: 'Impeccable',
      targetBytes: 12833,
      auxCount: 68,
      scriptsCount: 4,
      header: `---\nname: Impeccable\ndescription: High-craft UI polish, typography hierarchy, micro-interactions, and visual audit checklist for production interfaces.\ndomain: design-ui\n---\n\n## Typography & Hierarchy\nUse deliberate type scales, optical alignment, and tight tracking for display headings.\n\n## Micro-Interactions & Motion\nPrefer 150-220ms cubic-bezier transitions with GPU-only transform and opacity properties.\n\n## Visual Polish Audit\nVerify spacing rhythm, elevation consistency, dark-mode contrast, and focus rings.\n`
    },
    {
      dir: 'modern-web-guidance',
      name: 'Modern Web Guidance',
      targetBytes: 9039,
      auxCount: 215,
      scriptsCount: 6,
      header: `---\nname: Modern Web Guidance\ndescription: Modern web platform standards, Core Web Vitals, accessibility WCAG 2.2, semantic HTML, and progressive enhancement.\ndomain: design-ui\n---\n\n## Core Web Vitals & LCP\nPreload hero media, inline critical CSS, eliminate render-blocking scripts, and reserve intrinsic image aspect ratios.\n\n## Accessibility WCAG 2.2\nEnforce keyboard navigation, ARIA landmarks, visible focus states, and screen reader labels.\n`
    },
    {
      dir: 'gemini-frontend-design',
      name: 'Gemini Frontend Design',
      targetBytes: 16227,
      auxCount: 0,
      scriptsCount: 0,
      header: `---\nname: Gemini Frontend Design\ndescription: Bold editorial frontend architecture, expressive color palettes, asymmetric grid layouts, and bespoke component systems.\ndomain: design-ui\n---\n\n## Editorial Layout System\nBuild expressive grid compositions with strong focal points and generous whitespace.\n\n## Color & Surface Tokens\nDefine semantic surface tokens, accent scales, and high-contrast ink pairs.\n\n## Component Architecture\nCompose accessible primitives with clear state variants and zero visual clutter.\n`
    },
    {
      dir: 'frontend-design',
      name: 'Frontend Design',
      targetBytes: 9390,
      auxCount: 1,
      scriptsCount: 1,
      header: `---\nname: Frontend Design\ndescription: Practical frontend UI engineering for dashboards, forms, responsive tables, and design token systems.\ndomain: design-ui\n---\n\n## Dashboards & Data Tables\nKeep tables scannable, align numeric columns right, and provide responsive card fallbacks on mobile.\n\n## Forms & Validation UX\nShow inline validation near fields, preserve user input on error, and keep CTAs unmistakable.\n`
    }
  ];

  const skillSizes = {};
  for (const spec of specs) {
    const dir = path.join(skillsDir, spec.dir);
    fs.mkdirSync(dir, { recursive: true });
    const content = padToBytes(spec.header, spec.targetBytes, spec.name);
    fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8');
    skillSizes[spec.name] = byteLength(content);

    for (let i = 0; i < spec.auxCount; i++) {
      const isScript = i < spec.scriptsCount;
      const subDir = path.join(dir, isScript ? 'scripts' : 'assets');
      fs.mkdirSync(subDir, { recursive: true });
      const fileName = isScript ? `tool_${i + 1}.mjs` : `ref_${i + 1}.txt`;
      fs.writeFileSync(
        path.join(subDir, fileName),
        isScript ? `export const run = () => "${spec.name} script ${i + 1}";\n` : `Asset ${i + 1} for ${spec.name}\n`,
        'utf8'
      );
    }
  }

  return { skillsDir, specs, skillSizes };
}

function estTokens(bytes) {
  return Math.round(bytes / 4);
}

export function runBenchmark() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-ab-bench-'));
  try {
    const { skillsDir, skillSizes } = createFixture(tmpDir);
    const totalSkillMdBytes = Object.values(skillSizes).reduce((a, b) => a + b, 0);

    // Master skill size (the ONLY skill left in autoload) — Windows-safe via fileURLToPath
    const masterSkillPath = fileURLToPath(new URL('../skills/memory-cards/SKILL.md', import.meta.url));
    const masterSkillBytes = fs.existsSync(masterSkillPath) ? byteLength(fs.readFileSync(masterSkillPath, 'utf8')) : 640;

    // Index into Memory Cards + Vault with offload=true
    const store = new MemoryCardsStore({ homeDir: path.join(tmpDir, 'mc-home') });
    const indexReport = indexSkillsDirectory(store, {
      sourceDirs: [skillsDir],
      offload: true
    });
    const catalog = buildCatalog(store, { compact: true });

    // Simulated 8-turn mixed engineering session (4 design turns + 4 non-design turns)
    const queries = [
      { query: 'Impeccable typography hierarchy and visual polish audit', expectedSkill: 'Impeccable', directLoaded: ['Impeccable'] },
      { query: 'Core Web Vitals LCP and accessibility WCAG 2.2', expectedSkill: 'Modern Web Guidance', directLoaded: ['Modern Web Guidance'] },
      { query: 'Gemini Frontend Design editorial layout and color tokens', expectedSkill: 'Gemini Frontend Design', directLoaded: ['Gemini Frontend Design'] },
      { query: 'Frontend Design dashboards forms validation UX', expectedSkill: 'Frontend Design', directLoaded: ['Frontend Design'] },
      { query: 'PostgreSQL deadlock debugging in transaction pool', expectedSkill: null, directLoaded: [] },
      { query: 'Fix Docker compose healthcheck timeout on Alpine', expectedSkill: null, directLoaded: [] },
      { query: 'Write unit test for JWT expiration middleware', expectedSkill: null, directLoaded: [] },
      { query: 'Refactor Go HTTP graceful shutdown handler', expectedSkill: null, directLoaded: [] }
    ];

    // Direct skills fixed per-turn catalog overhead (descriptions + triggers of 4 skills)
    const directFixedPerTurnBytes = 1480;
    // Memory Cards fixed per-turn overhead (1 single master skill description)
    const mcFixedPerTurnBytes = 240;

    let directTotalBytes = 0;
    let mcTotalBytes = 0;
    let mcTop1Hits = 0;
    let mcAbstentions = 0;
    const designQueries = queries.filter((q) => q.expectedSkill !== null).length;
    const nonDesignQueries = queries.filter((q) => q.expectedSkill === null).length;

    const perTurn = [];
    for (const q of queries) {
      const directTaskBytes = q.directLoaded.reduce((a, name) => a + (skillSizes[name] || 0), 0);
      const directTurnBytes = directFixedPerTurnBytes + directTaskBytes;
      directTotalBytes += directTurnBytes;

      const res = store.resolve(q.query, { plane: 'agent', budgetBytes: 4000 });
      const mcTurnBytes = mcFixedPerTurnBytes + (res.status === 'matched' ? res.usedBytes : 0);
      mcTotalBytes += mcTurnBytes;

      if (q.expectedSkill) {
        const topTitle = res.cards[0]?.title || '';
        if (topTitle.toLowerCase().includes(q.expectedSkill.toLowerCase())) {
          mcTop1Hits++;
        }
      } else if (res.status === 'no_match') {
        mcAbstentions++;
      }

      perTurn.push({
        query: q.query,
        expected: q.expectedSkill || 'ABSTAIN',
        directBytes: directTurnBytes,
        mcBytes: mcTurnBytes,
        mcStatus: res.status,
        mcTopCard: res.cards[0]?.id || null
      });
    }

    const savingsPct = Number((((directTotalBytes - mcTotalBytes) / directTotalBytes) * 100).toFixed(1));
    const remainingLooseSkills = fs.readdirSync(skillsDir).length;

    return {
      fixture: {
        skillsIndexed: indexReport.indexedCount,
        totalSkillMdBytes,
        totalAuxFilesPreserved: indexReport.totalAuxFilesPreserved,
        totalScriptsDetected: indexReport.totalScriptsDetected,
        remainingLooseSkillsInAutoload: remainingLooseSkills
      },
      summary: {
        masterSkillBytes,
        catalogJsonBytes: catalog.bytes,
        directSessionBytes: directTotalBytes,
        directSessionEstTokens: estTokens(directTotalBytes),
        memoryCardsSessionBytes: mcTotalBytes,
        memoryCardsSessionEstTokens: estTokens(mcTotalBytes),
        contextSavingsPct: savingsPct,
        designTop1Accuracy: `${mcTop1Hits}/${designQueries}`,
        outOfDomainAbstention: `${mcAbstentions}/${nonDesignQueries}`
      },
      perTurn
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  const result = runBenchmark();
  console.log(JSON.stringify(result, null, 2));
}
