import { byteLength } from './store.mjs';

/**
 * Generates the compact JSON routing catalog so the single master skill
 * can tell the agent exactly what exists per plane/domain with minimal tokens.
 */
export function buildCatalog(store, options = {}) {
  const allCards = store.listCards();

  const agentSkills = {};
  const userDecisions = {
    personal_architectures: [],
    projects: {}
  };
  const knowledgePacks = {};

  for (const card of allCards) {
    if (card.plane === 'agent') {
      if (card.kind === 'skill') {
        const domain = card.domain || 'general';
        if (!agentSkills[domain]) agentSkills[domain] = [];
        agentSkills[domain].push({
          id: card.id,
          title: card.title,
          triggers: card.triggers.slice(0, 8),
          vault: card.vaultPath || undefined,
          scripts: card.scripts?.length ? card.scripts.map((s) => s.name) : undefined
        });
      }
    } else if (card.plane === 'user_decision') {
      const entry = {
        id: card.id,
        title: card.title,
        domain: card.domain,
        triggers: card.triggers.slice(0, 6)
      };
      if (card.project) {
        if (!userDecisions.projects[card.project]) {
          userDecisions.projects[card.project] = [];
        }
        userDecisions.projects[card.project].push(entry);
      } else {
        userDecisions.personal_architectures.push(entry);
      }
    } else if (card.plane === 'knowledge') {
      const packName = card.pack || card.domain || 'default';
      if (!knowledgePacks[packName]) {
        knowledgePacks[packName] = {
          pack: packName,
          card_count: 0,
          topics: []
        };
      }
      knowledgePacks[packName].card_count++;
      if (card.kind === 'knowledge_index' || knowledgePacks[packName].topics.length < 8) {
        knowledgePacks[packName].topics.push({
          id: card.id,
          title: card.title,
          triggers: card.triggers.slice(0, 5)
        });
      }
    }
  }

  // Include explicit project bindings from store.data.projects
  for (const [projectName, binding] of Object.entries(store.data.projects || {})) {
    if (!userDecisions.projects[projectName]) {
      userDecisions.projects[projectName] = [];
    }
    if (binding.summary && !userDecisions.projects[projectName].some((e) => e.id === binding.primaryCardId)) {
      userDecisions.projects[projectName].push({
        id: binding.primaryCardId,
        title: binding.summary,
        style: binding.style || undefined
      });
    }
  }

  const catalog = {
    version: '0.2.0',
    generated_at: new Date().toISOString(),
    totals: {
      cards: allCards.length,
      links: store.data.links.length,
      skills: Object.values(agentSkills).reduce((a, arr) => a + arr.length, 0),
      user_decisions:
        userDecisions.personal_architectures.length +
        Object.values(userDecisions.projects).reduce((a, arr) => a + arr.length, 0),
      knowledge_packs: Object.keys(knowledgePacks).length
    },
    routing: {
      agent_skills: agentSkills,
      user_decisions: userDecisions,
      knowledge_packs: knowledgePacks
    }
  };

  if (options.compact) {
    return {
      ...catalog,
      bytes: byteLength(JSON.stringify(catalog))
    };
  }
  return catalog;
}
