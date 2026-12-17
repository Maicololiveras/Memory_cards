import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { getCachedStore } from './store.mjs';
import { syncSkillsRegistry } from './skill-indexer.mjs';

export const GENTLE_PI_SKILLS_BEGIN = '<!-- gentle-pi effective skills begin -->';
export const GENTLE_PI_SKILLS_END = '<!-- gentle-pi effective skills end -->';
export const MC_CONTEXT_BEGIN = '<!-- memory-cards context begin -->';
export const MC_CONTEXT_END = '<!-- memory-cards context end -->';

export const DEFAULT_MASTER_SKILL_PATH = fileURLToPath(
  new URL('../skills/memory-cards/SKILL.md', import.meta.url)
);

const MASTER_SKILL_FALLBACK_DESC =
  'On-demand procedural memory & skills router (<= 4 KB). Resolves indexed skills, user architecture decisions, and RAG-less knowledge packs.';

/**
 * Removes a marker-delimited block from prompt text while normalizing surrounding blank lines.
 */
export function stripMarkedBlock(text, beginMarker, endMarker) {
  const input = String(text || '');
  if (!input) return '';
  let out = input;
  while (true) {
    const start = out.indexOf(beginMarker);
    if (start === -1) break;
    const end = out.indexOf(endMarker, start + beginMarker.length);
    if (end === -1) {
      out = out.slice(0, start);
      break;
    }
    const before = out.slice(0, start).replace(/\s+$/, '');
    const after = out.slice(end + endMarker.length).replace(/^\s+/, '');
    out = before && after ? `${before}\n\n${after}` : before || after;
  }
  return out.trim();
}

/**
 * Idempotently replaces or appends a marker-delimited block in prompt text.
 */
export function upsertMarkedBlock(text, beginMarker, endMarker, content) {
  const cleaned = stripMarkedBlock(text, beginMarker, endMarker);
  const body = String(content || '').trim();
  if (!body) return cleaned;
  const block = `${beginMarker}\n${body}\n${endMarker}`;
  return cleaned ? `${cleaned}\n\n${block}` : block;
}

/**
 * Collapses `systemPromptOptions.skills` down to the single ultra-compact `memory-cards` skill.
 * Preserves the existing `memory-cards` entry if already discovered by Pi, otherwise synthesizes
 * a minimal entry pointing to the bundled `skills/memory-cards/SKILL.md`.
 */
export function compactSkillRegistryList(skills, masterSkillPath = DEFAULT_MASTER_SKILL_PATH) {
  const list = Array.isArray(skills) ? skills : [];
  let master = null;
  let suppressedCount = 0;

  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const name = String(s.name || '').trim().toLowerCase();
    if (name === 'memory-cards') {
      master = { ...s, disableModelInvocation: false };
    } else if (!s.disableModelInvocation) {
      suppressedCount++;
    }
  }

  if (!master) {
    master = {
      name: 'memory-cards',
      description: MASTER_SKILL_FALLBACK_DESC,
      filePath: masterSkillPath,
      disableModelInvocation: false,
      sourceInfo: { scope: 'user', origin: 'memory-cards-extension' }
    };
  }

  return {
    skills: [master],
    suppressedCount
  };
}

/**
 * Fast-path (< 5 ms) session_start context builder using precomputed store snapshots.
 */
export function buildPrecomputedSessionInjection(store, cwd = process.cwd()) {
  const projectKey = cwd ? path.basename(path.resolve(cwd)) : '';
  const snap = store.getPrecomputedSessionContext(projectKey);
  const blocks = [];
  if (snap.projectBrief && snap.projectBrief.found && snap.projectBrief.renderedBlock) {
    blocks.push(snap.projectBrief.renderedBlock);
  }
  if (snap.catalogTag) {
    blocks.push(snap.catalogTag);
  }
  return {
    projectBrief: snap.projectBrief,
    catalogSummary: snap.catalogSummary,
    renderedText: blocks.join('\n\n')
  };
}

/**
 * Real Gentle Shell `before_agent_start` runtime interceptor:
 * 1. Runs delta-only `syncSkillsRegistry` (< 5 ms fast-path via manifest.json sha256 + mtimeMs).
 * 2. Replaces `event.systemPromptOptions.skills` with ONLY the 1 ultra-compact `memory-cards` skill.
 * 3. Strips `<!-- gentle-pi effective skills begin -->...<!-- gentle-pi effective skills end -->`
 *    so Gentle Shell's `skill-registry.ts` does not re-bloat the system prompt with loose skills.
 * 4. Injects precomputed `<memory_cards_project_architecture>` + `<memory_cards_catalog_summary>`
 *    idempotently inside `<!-- memory-cards context begin/end -->`.
 */
export function interceptBeforeAgentStart(event, options = {}) {
  const t0 = performance.now();
  const cwd = options.cwd || process.cwd();
  const store =
    options.store ||
    getCachedStore({
      homeDir: options.homeDir || process.env.MEMORY_CARDS_HOME,
      dbPath: options.dbPath || process.env.MEMORY_CARDS_DB
    });

  let sync = null;
  if (options.autoSync !== false) {
    sync = syncSkillsRegistry(store, {
      sourceDirs: options.sourceDirs,
      cwd,
      offload: Boolean(options.offload)
    });
  }

  if (!event || typeof event !== 'object') {
    return {
      interceptedSkillsCount: 0,
      strippedGentlePiBlock: false,
      activeSkill: 'memory-cards',
      sync,
      contextInjected: false,
      elapsedMs: Number((performance.now() - t0).toFixed(3))
    };
  }

  if (!event.systemPromptOptions || typeof event.systemPromptOptions !== 'object') {
    event.systemPromptOptions = {};
  }

  // 1. Leave only 1 ultra-compact skill in systemPromptOptions.skills
  const compacted = compactSkillRegistryList(
    event.systemPromptOptions.skills,
    options.masterSkillPath || DEFAULT_MASTER_SKILL_PATH
  );
  event.systemPromptOptions.skills = compacted.skills;

  // 2. Strip Gentle Shell's `skill-registry.ts` appended effective skills block
  const prevAppend = String(event.systemPromptOptions.appendSystemPrompt || '');
  const strippedGentlePiBlock = prevAppend.includes(GENTLE_PI_SKILLS_BEGIN);
  const withoutGentlePi = stripMarkedBlock(prevAppend, GENTLE_PI_SKILLS_BEGIN, GENTLE_PI_SKILLS_END);

  // 3. Inject precomputed project brief + catalog summary idempotently
  const sessionCtx = buildPrecomputedSessionInjection(store, cwd);
  const nextAppend = upsertMarkedBlock(
    withoutGentlePi,
    MC_CONTEXT_BEGIN,
    MC_CONTEXT_END,
    sessionCtx.renderedText
  );
  event.systemPromptOptions.appendSystemPrompt = nextAppend;

  return {
    interceptedSkillsCount: compacted.suppressedCount,
    strippedGentlePiBlock,
    activeSkill: 'memory-cards',
    sync,
    contextInjected: Boolean(sessionCtx.renderedText),
    projectBriefFound: Boolean(sessionCtx.projectBrief?.found),
    catalogSummary: sessionCtx.catalogSummary,
    elapsedMs: Number((performance.now() - t0).toFixed(3))
  };
}
