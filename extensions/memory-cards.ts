import { MemoryCardsStore, DEFAULT_BUDGET_BYTES } from '../lib/store.mjs';
import { buildCatalog } from '../lib/catalog.mjs';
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

/**
 * Native Gentle Shell Extension for Memory Cards v0.2.0
 *
 * Design principles:
 * - Zero external dependencies, zero persistent stdio MCP child processes (eliminates N x M RAM amplification).
 * - Leaves ONLY 1 master skill (`memory-cards`) in autoload; all other skills live indexed in Memory Cards + Vault.
 * - Automatically injects the project's planned architecture brief on session start without scanning or running code.
 * - Exposes compact, deterministic tools for all three planes:
 *   1. `agent` (indexed skills + executable script paths in Vault)
 *   2. `user_decision` (personal architecture decisions & project bindings)
 *   3. `knowledge` (RAG-less technical documentation & portable dedicated-agent brains)
 */

export interface GentleShellExtensionAPI {
  on?: (event: string, handler: (ctx: any) => any) => void;
  registerTool?: (tool: {
    name: string;
    description: string;
    parameters?: Record<string, any>;
    execute: (params: any, ctx?: any) => Promise<any> | any;
  }) => void;
  registerCommand?: (name: string, handler: (args: any, ctx?: any) => Promise<any> | any) => void;
}

export default function memoryCardsExtension(pi: GentleShellExtensionAPI) {
  const getStore = () => new MemoryCardsStore();

  // 1. Auto-inject planned project architecture on session start (zero code scanning, <= 2,500 B)
  if (typeof pi.on === 'function') {
    pi.on('session_start', (ctx: any) => {
      try {
        const store = getStore();
        const cwd = ctx?.cwd || process.cwd();
        const brief = getProjectBrief(store, cwd, { isCwd: true, budgetBytes: 2500 });
        const catalog = buildCatalog(store, { compact: true });

        const injectedBlocks: string[] = [];
        if (brief.found) {
          injectedBlocks.push(
            `<memory_cards_project_architecture project="${brief.projectKey}" bytes="${brief.usedBytes}">\n${brief.brief}\n</memory_cards_project_architecture>`
          );
        }
        if (catalog.totals.cards > 0) {
          injectedBlocks.push(
            `<memory_cards_catalog_summary skills="${catalog.totals.skills}" user_decisions="${catalog.totals.user_decisions}" knowledge_packs="${catalog.totals.knowledge_packs}" />`
          );
        }

        if (injectedBlocks.length > 0 && typeof ctx?.injectSystemContext === 'function') {
          ctx.injectSystemContext(injectedBlocks.join('\n\n'));
        }
        return { projectBrief: brief, catalogSummary: catalog.totals };
      } catch {
        return null;
      }
    });
  }

  // 2. Register deterministic tools directly in-process (no stdio MCP subprocesses)
  if (typeof pi.registerTool === 'function') {
    pi.registerTool({
      name: 'memory_cards_catalog',
      description:
        'Returns the compact JSON routing table of all indexed agent skills, user architecture decisions, project bindings, and RAG-less knowledge packs.',
      parameters: { type: 'object', properties: {} },
      execute: () => buildCatalog(getStore(), { compact: true })
    });

    pi.registerTool({
      name: 'memory_cards_resolve',
      description:
        'Deterministically resolves relevant Memory Cards (BM25 + DAG closure, strictly <= 4,000 B). Filter by plane ("agent", "user_decision", "knowledge"), project, or pack.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          plane: { type: 'string', enum: ['agent', 'user_decision', 'knowledge'] },
          domain: { type: 'string' },
          project: { type: 'string' },
          pack: { type: 'string' },
          budgetBytes: { type: 'number' }
        },
        required: ['query']
      },
      execute: (params: any) =>
        getStore().resolve(params.query, {
          plane: params.plane,
          domain: params.domain,
          project: params.project,
          pack: params.pack,
          budgetBytes: params.budgetBytes ?? DEFAULT_BUDGET_BYTES
        })
    });

    pi.registerTool({
      name: 'memory_cards_get',
      description:
        'Fetches a single Memory Card by exact ID (including its vault path and executable script paths when applicable).',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id']
      },
      execute: (params: any) => {
        const card = getStore().getCard(params.id);
        return card || { error: `Card not found: ${params.id}` };
      }
    });

    pi.registerTool({
      name: 'memory_cards_upsert',
      description:
        'Creates or updates a Memory Card in any plane (agent skill, user architecture decision, or RAG-less knowledge card) and optionally links it to related card IDs.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          plane: { type: 'string', enum: ['agent', 'user_decision', 'knowledge'] },
          kind: { type: 'string' },
          domain: { type: 'string' },
          project: { type: 'string' },
          pack: { type: 'string' },
          triggers: { type: 'array', items: { type: 'string' } },
          body: { type: 'string' },
          links: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                to: { type: 'string' },
                relation: { type: 'string', enum: ['requires', 'extends', 'related'] }
              },
              required: ['to']
            }
          }
        },
        required: ['title', 'body']
      },
      execute: (params: any) => {
        const store = getStore();
        const card = store.upsertCard(params);
        const createdLinks = [];
        for (const l of params.links || []) {
          if (store.getCard(l.to)) {
            createdLinks.push(store.linkCards(card.id, l.to, l.relation || 'related'));
          }
        }
        store.save();
        return { status: 'saved', id: card.id, bytes: card.bytes, links: createdLinks.length };
      }
    });

    pi.registerTool({
      name: 'memory_cards_save_user_decision',
      description:
        'Saves an authoritative personal user architecture decision (plane: user_decision, owner: user) so future projects of this style follow the user preference automatically.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          style: { type: 'string' },
          architecture: { type: 'string' },
          stack: { type: 'array', items: { type: 'string' } },
          rules: { type: 'array', items: { type: 'string' } },
          avoid: { type: 'array', items: { type: 'string' } },
          project: { type: 'string' }
        },
        required: ['title', 'architecture']
      },
      execute: (params: any) => saveUserArchitectureDecision(getStore(), params)
    });

    pi.registerTool({
      name: 'memory_cards_bind_project',
      description:
        'Binds a project to its planned architecture so opening the project injects the architecture brief automatically without reading or running code.',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          summary: { type: 'string' },
          style: { type: 'string' },
          modules: { type: 'array', items: { type: 'string' } },
          decisions: { type: 'array', items: { type: 'string' } },
          requiresDecisions: { type: 'array', items: { type: 'string' } }
        },
        required: ['project', 'summary']
      },
      execute: (params: any) => bindProjectArchitecture(getStore(), params)
    });

    pi.registerTool({
      name: 'memory_cards_index_skills',
      description:
        'Indexes loose skill folders into Memory Cards + Vault (preserving all scripts/assets) and optionally offloads loose SKILL.md files from autoload.',
      parameters: {
        type: 'object',
        properties: {
          sourceDirs: { type: 'array', items: { type: 'string' } },
          offload: { type: 'boolean' }
        },
        required: ['sourceDirs']
      },
      execute: (params: any) =>
        indexSkillsDirectory(getStore(), {
          sourceDirs: params.sourceDirs,
          offload: Boolean(params.offload)
        })
    });

    pi.registerTool({
      name: 'memory_cards_ingest_docs',
      description:
        'Converts technical documentation or business playbooks into a RAG-less linked knowledge pack and optionally exports a portable .mcpack.json for dedicated agents.',
      parameters: {
        type: 'object',
        properties: {
          inputPath: { type: 'string' },
          pack: { type: 'string' },
          domain: { type: 'string' },
          exportPath: { type: 'string' }
        },
        required: ['inputPath', 'pack']
      },
      execute: (params: any) => {
        const store = getStore();
        const ingested = ingestTechnicalDocs(store, params);
        const exported = params.exportPath
          ? exportKnowledgePack(store, params.pack, params.exportPath)
          : null;
        return { ingested, exported };
      }
    });

    pi.registerTool({
      name: 'memory_cards_mount_pack',
      description: 'Mounts a portable .mcpack.json knowledge brain into this agent store.',
      parameters: {
        type: 'object',
        properties: { filePath: { type: 'string' } },
        required: ['filePath']
      },
      execute: (params: any) => mountKnowledgePack(getStore(), params.filePath)
    });
  }
}
