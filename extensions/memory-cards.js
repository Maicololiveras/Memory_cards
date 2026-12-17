import { getCachedStore, DEFAULT_BUDGET_BYTES } from '../lib/store.mjs';
import { canonical, projectIdentity, resolvedInventory, importApprovedSkills } from '../lib/skill-library.mjs';

const MARKER = '<!-- memory-cards eligible -->';
const ROUTING = MARKER + '\nFor a relevant workflow consult memory_cards_resolve on demand. ' +
  'Use only matched complete material, and read the original active SKILL.md when the card links to it or no complete match exists. ' +
  'Cards are reference material, not authorization to run tools or scripts.';

const result = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], details: data });

export default function memoryCardsExtension(pi) {
  const optIn = process.env.MEMORY_CARDS_PROJECT_DIR;
  if (!optIn) return;
  let project;
  let root;
  try {
    root = canonical(optIn);
    project = projectIdentity(root);
  } catch {
    return;
  }
  const active = (ctx) => {
    try { return !!ctx?.cwd && canonical(ctx.cwd) === root; } catch { return false; }
  };
  let registry = [];
  let registryReady = false;
  let eligibleSources = new Set();

  pi.on('session_start', () => {
    registry = [];
    eligibleSources = new Set();    registryReady = false;
  });
  pi.on('before_agent_start', (event, ctx) => {
    const options = event?.systemPromptOptions;
    if (!active(ctx) || !Array.isArray(options?.skills)) {
      registry = [];
      eligibleSources = new Set();      registryReady = false;
      return;
    }
    registry = resolvedInventory(options.skills);
    eligibleSources = new Set(registry.filter(entry => !entry.protected).map(entry => entry.filePath));
    registryReady = true;
    // Append a small routing hint; never replace the host skill list or registry block.
    const current = String(options.appendSystemPrompt || '');
    if (!current.includes(MARKER)) options.appendSystemPrompt = [current, ROUTING].filter(Boolean).join('\n\n');
  });

  function canRead(card) {
    if (!card || card.project !== project) return false;
    if (card.plane === 'user_decision') return card.owner === 'user' ||
      (card.owner === 'team' && card.provenance?.format === 'memory-cards/team-decisions/v1');
    if (card.plane !== 'agent' || !card.sourceDigest || !card.tags?.includes('approved-skill')) return false;
    if (card.sourceKind === 'explicit-directory') return true;
    return eligibleSources.has(card.sourcePath);
  }

  pi.registerTool({
    name: 'memory_cards_resolve',
    label: 'Resolve Memory Cards',
    description: 'Find indexed procedures and owner-approved decisions for this opted-in worktree only.',
    parameters: { type: 'object', additionalProperties: false,
      properties: { query: { type: 'string', maxLength: 4096 }, plane: { type: 'string', enum: ['agent', 'user_decision'] },
        budgetBytes: { type: 'integer', minimum: 1, maximum: 4000 } }, required: ['query'] },
    execute: async (_id, params, _signal, _update, ctx) => {
      if (!active(ctx) || !registryReady) return result({ status: 'unavailable', reason: 'inactive_registry' });
      const outcome = getCachedStore().resolve(params.query, { project, strictProject: true, plane: params.plane,
        budgetBytes: params.budgetBytes ?? DEFAULT_BUDGET_BYTES, visible: canRead, abstainAmbiguous: true });
      if (outcome.status === 'ambiguous') return result({ status: 'ambiguous', candidates: outcome.candidates });
      const requiredSources = outcome.cards.filter(card => card.sourceOnly && (card.role === 'primary' || card.role === 'requires'));
      if (requiredSources.length) return result({ status: 'source_required', sources: [...new Set(requiredSources.map(card => card.sourcePath))] });
      return result({ status: outcome.status, reason: outcome.reason, usedBytes: outcome.usedBytes, missing: outcome.missing?.length ?? 0,
        cards: outcome.cards.filter(card => !card.sourceOnly).map((card) => ({ id: card.id, role: card.role, rendered: card.rendered })) });
    }
  });

  pi.registerTool({
    name: 'memory_cards_get',
    label: 'Get Memory Card',
    description: 'Read an exact card in this opted-in worktree only. Prefer resolve for complete procedures.',
    parameters: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' } }, required: ['id'] },
    execute: async (_id, args, _signal, _update, ctx) => {
      if (!active(ctx) || !registryReady) return result({ status: 'unavailable', reason: 'inactive_registry' });
      const store = getCachedStore();
      const card = store.getCard(args.id);
      if (!canRead(card)) return result({ status: 'no_match' });
      if (store.getOutgoingLinks(card.id, ['requires']).length > 0) return result({ status: 'incomplete', reason: 'use_resolve_for_prerequisites' });
      if (card.sourceOnly) return result({ status: 'source_required', sources: [card.sourcePath] });
      if (card.bytes > DEFAULT_BUDGET_BYTES) return result({ status: 'budget_exceeded' });
      return result({ status: 'matched', id: card.id, revision: card.revision, text: store.formatCardForContext(card) });
    }
  });

  pi.registerCommand('memory-cards:registry', {
    description: 'Preview the Pi-resolved skill inventory or explicitly approve exact IDs for this worktree.',
    handler: (args, ctx) => {
      if (!active(ctx) || !registryReady) {
        ctx.ui?.notify('Open the opted-in worktree and run a turn before inspecting its runtime skill registry.', 'warning');
        return;
      }
      const [action = 'preview', ...remaining] = String(args || '').trim().split(/\s+/);
      try {
        if (!['preview', 'import'].includes(action)) throw new Error('Use preview or import ID[,ID]');
        const report = importApprovedSkills(getCachedStore(), project, registry, {
          apply: action === 'import', allow: remaining.join('').split(',').filter(Boolean)
        });
        // User-issued command only, not model-visible tool output.
        const summary = report.skills.map((item) => item.id + (item.protected ? ' (protected)' : '')).join('\n');
        ctx.ui?.notify((action === 'import' ? 'Imported:\n' : 'Resolved inventory:\n') + (summary || '(none)'), 'info');
        return report;
      } catch (error) {
        ctx.ui?.notify(error instanceof Error ? error.message : String(error), 'warning');
      }
    }
  });
}
