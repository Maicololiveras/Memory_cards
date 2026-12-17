import { fileURLToPath } from 'node:url';
import { getCachedStore, DEFAULT_BUDGET_BYTES } from '../lib/store.mjs';

/**
 * Native Gentle Shell Extension for Memory Cards v0.2.0
 *
 * Design principles (8 GB RAM Windows hardened):
 * - Zero external dependencies, zero persistent stdio MCP child processes (eliminates N x M RAM amplification).
 * - Lazy dynamic `import()` for all heavy/write modules so cold startup stays near zero.
 * - In-memory store cache invalidated by `mtimeMs:size` + precomputed project brief & catalog summary.
 * - Real Gentle Shell `before_agent_start` runtime interception:
 *   1. Delta-only `manifest.json` (`sha256` + `mtimeMs`) skill sync (< 5 ms fast-path when unchanged).
 *   2. Collapses `systemPromptOptions.skills` to 1 ultra-compact `memory-cards` skill.
 *   3. Strips `<!-- gentle-pi effective skills begin/end -->` and injects precomputed project brief + catalog summary.
 * - Exposes rollback command (`memory-cards:restore` / `memory_cards_restore_skills`) and RAG-less `validate_pack`.
 */

const MASTER_SKILL_PATH = fileURLToPath(new URL('../skills/memory-cards/SKILL.md', import.meta.url));

// Cached lazy dynamic imports — never loaded on cold boot unless invoked
let _catalogMod: Promise<any> | null = null;
let _indexerMod: Promise<any> | null = null;
let _interceptorMod: Promise<any> | null = null;
let _archMod: Promise<any> | null = null;
let _ingestorMod: Promise<any> | null = null;

const loadCatalog = () => (_catalogMod ??= import('../lib/catalog.mjs'));
const loadIndexer = () => (_indexerMod ??= import('../lib/skill-indexer.mjs'));
const loadInterceptor = () => (_interceptorMod ??= import('../lib/runtime-interceptor.mjs'));
const loadArchitecture = () => (_archMod ??= import('../lib/architecture-plane.mjs'));
const loadDocIngestor = () => (_ingestorMod ??= import('../lib/doc-ingestor.mjs'));

export interface GentleShellExtensionAPI {
  on?: (event: string, handler: (...args: any[]) => any) => void;
  registerTool?: (tool: {
    name: string;
    description: string;
    parameters?: Record<string, any>;
    execute: (params: any, ctx?: any) => Promise<any> | any;
  }) => void;
  registerCommand?: (name: string, handler: (args: any, ctx?: any) => Promise<any> | any) => void;
}

export default function memoryCardsExtension(pi: GentleShellExtensionAPI) {
  const getStore = () => getCachedStore();

  // 1. Runtime hooks: session_start (fast precomputed brief) + before_agent_start (skill-registry interception)
  if (typeof pi.on === 'function') {
    pi.on('session_start', async (arg1: any, arg2?: any) => {
      try {
        const ctx = arg2 || arg1 || {};
        const cwd = ctx?.cwd || process.cwd();
        const store = getStore();
        const { buildPrecomputedSessionInjection } = await loadInterceptor();
        const injection = buildPrecomputedSessionInjection(store, cwd);

        if (injection.renderedText && typeof ctx?.injectSystemContext === 'function') {
          ctx.injectSystemContext(injection.renderedText);
        }
        return {
          projectBrief: injection.projectBrief,
          catalogSummary: injection.catalogSummary
        };
      } catch {
        return null;
      }
    });

    pi.on('before_agent_start', async (event: any, ctx?: any) => {
      try {
        const cwd = ctx?.cwd || process.cwd();
        const { interceptBeforeAgentStart } = await loadInterceptor();
        return interceptBeforeAgentStart(event, {
          cwd,
          store: getStore(),
          masterSkillPath: MASTER_SKILL_PATH,
          autoSync: true,
          offload: process.env.MEMORY_CARDS_AUTO_OFFLOAD === '1'
        });
      } catch {
        return null;
      }
    });
  }

  // 2. Slash / extension commands for quick registry sync, rollback, and catalog inspection
  if (typeof pi.registerCommand === 'function') {
    pi.registerCommand('memory-cards:sync', async (args: any, ctx?: any) => {
      const { syncSkillsRegistry } = await loadIndexer();
      return syncSkillsRegistry(getStore(), {
        cwd: ctx?.cwd || process.cwd(),
        sourceDirs: args?.sourceDirs,
        offload: Boolean(args?.offload),
        force: Boolean(args?.force)
      });
    });

    pi.registerCommand('memory-cards:restore', async (args: any) => {
      const { restoreSkillsFromVault } = await loadIndexer();
      return restoreSkillsFromVault(getStore(), {
        skill: args?.skill,
        targetDir: args?.targetDir
      });
    });

    pi.registerCommand('memory-cards:catalog', async () => {
      const { buildCatalog } = await loadCatalog();
      return buildCatalog(getStore(), { compact: true });
    });
  }

  // 3. Register deterministic tools directly in-process (no stdio MCP subprocesses)
  if (typeof pi.registerTool === 'function') {
    pi.registerTool({
      name: 'memory_cards_catalog',
      description:
        'Returns the compact JSON routing table of all indexed agent skills, user architecture decisions, project bindings, and RAG-less knowledge packs.',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        const { buildCatalog } = await loadCatalog();
        return buildCatalog(getStore(), { compact: true });
      }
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
      execute: async (params: any) => {
        const { saveUserArchitectureDecision } = await loadArchitecture();
        return saveUserArchitectureDecision(getStore(), params);
      }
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
      execute: async (params: any) => {
        const { bindProjectArchitecture } = await loadArchitecture();
        return bindProjectArchitecture(getStore(), params);
      }
    });

    pi.registerTool({
      name: 'memory_cards_index_skills',
      description:
        'Delta-syncs loose skill folders into Memory Cards + Vault using manifest.json (sha256 + mtimeMs fast-path < 5 ms) and optionally offloads loose SKILL.md files from autoload.',
      parameters: {
        type: 'object',
        properties: {
          sourceDirs: { type: 'array', items: { type: 'string' } },
          offload: { type: 'boolean' },
          force: { type: 'boolean' }
        }
      },
      execute: async (params: any, ctx?: any) => {
        const { syncSkillsRegistry } = await loadIndexer();
        return syncSkillsRegistry(getStore(), {
          sourceDirs: params?.sourceDirs,
          cwd: ctx?.cwd || process.cwd(),
          offload: Boolean(params?.offload),
          force: Boolean(params?.force)
        });
      }
    });

    pi.registerTool({
      name: 'memory_cards_restore_skills',
      description:
        'Rollback command: restores offloaded skills from ~/.memory-cards/skills-vault/ back to their original autoload directories (or a custom targetDir).',
      parameters: {
        type: 'object',
        properties: {
          skill: { type: 'string' },
          targetDir: { type: 'string' }
        }
      },
      execute: async (params: any) => {
        const { restoreSkillsFromVault } = await loadIndexer();
        return restoreSkillsFromVault(getStore(), {
          skill: params?.skill,
          targetDir: params?.targetDir
        });
      }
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
      execute: async (params: any) => {
        const { ingestTechnicalDocs, exportKnowledgePack } = await loadDocIngestor();
        const store = getStore();
        const ingested = ingestTechnicalDocs(store, params);
        const exported = params.exportPath
          ? exportKnowledgePack(store, params.pack, params.exportPath)
          : null;
        return { ingested, exported };
      }
    });

    pi.registerTool({
      name: 'memory_cards_validate_pack',
      description:
        'Validates a RAG-less .mcpack.json knowledge pack (schema, <= 4 KB card budgets, link referential integrity, DAG acyclicity on requires/extends, and checksum).',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          maxCardBytes: { type: 'number' }
        },
        required: ['filePath']
      },
      execute: async (params: any) => {
        const { validateKnowledgePack } = await loadDocIngestor();
        return validateKnowledgePack(params.filePath, {
          maxCardBytes: params.maxCardBytes ?? DEFAULT_BUDGET_BYTES
        });
      }
    });

    pi.registerTool({
      name: 'memory_cards_mount_pack',
      description: 'Validates and mounts a portable .mcpack.json knowledge brain into this agent store.',
      parameters: {
        type: 'object',
        properties: { filePath: { type: 'string' } },
        required: ['filePath']
      },
      execute: async (params: any) => {
        const { mountKnowledgePack } = await loadDocIngestor();
        return mountKnowledgePack(getStore(), params.filePath);
      }
    });
  }
}
