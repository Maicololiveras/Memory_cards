#!/usr/bin/env node
import fs from 'node:fs';
import { createTeamDecisionHandoff, importTeamDecisionHandoff } from '../lib/decision-handoff.mjs';
import { directoryInventory, projectIdentity, importApprovedSkills, restoreVerifiedSkill } from '../lib/skill-library.mjs';
import path from 'node:path';
import { getCachedStore, DEFAULT_BUDGET_BYTES } from '../lib/store.mjs';
import { buildCatalog } from '../lib/catalog.mjs';
import {
  indexSkillsDirectory,
  syncSkillsRegistry,
  restoreSkillsFromVault
} from '../lib/skill-indexer.mjs';
import {
  saveUserArchitectureDecision,
  bindProjectArchitecture,
  getProjectBrief
} from '../lib/architecture-plane.mjs';
import {
  ingestTechnicalDocs,
  exportKnowledgePack,
  mountKnowledgePack,
  validateKnowledgePack
} from '../lib/doc-ingestor.mjs';
import {
  PACKAGE_VERSION,
  SUPPORTED_TARGETS,
  installForAgents
} from '../lib/agent-installer.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-v' || token === '--version') {
      args.version = true;
    } else if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function splitCsv(val) {
  if (!val || typeof val !== 'string') return [];
  return val.split(',').map((s) => s.trim()).filter(Boolean);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version || args._[0] === 'version') {
    console.log(PACKAGE_VERSION);
    return;
  }

  const cmd = args._[0] || 'help';

  if (cmd === 'install' || cmd === 'uninstall') {
    try {
      const report = installForAgents({
        targets: splitCsv(args.target || args.targets),
        location: args.location || 'global',
        homeDir: args.home || process.env.MEMORY_CARDS_AGENT_HOME,
        command: args.command || 'memory-cards',
        dbPath: args.db || process.env.MEMORY_CARDS_DB || '',
        dryRun: Boolean(args['dry-run']),
        uninstall: cmd === 'uninstall' || Boolean(args.uninstall)
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  }

  const store = getCachedStore({
    homeDir: args.home || process.env.MEMORY_CARDS_HOME,
    dbPath: args.db || process.env.MEMORY_CARDS_DB
  });

  switch (cmd) {
    case 'export-team-decisions': {
      if (typeof args['project-dir'] !== 'string') throw new Error('--project-dir is required');
      if (args.apply && typeof args.out !== 'string') throw new Error('--out is required with --apply');
      const report = createTeamDecisionHandoff(store, { project: projectIdentity(args['project-dir']),
        allow: splitCsv(args.allow), output: args.apply ? args.out : undefined });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    case 'import-team-decisions': {
      if (typeof args['project-dir'] !== 'string' || typeof args.file !== 'string') throw new Error('--project-dir and --file are required');
      const report = importTeamDecisionHandoff(store, { project: projectIdentity(args['project-dir']),
        input: args.file, sourceProject: args['source-project'], checksum: args.checksum, apply: args.apply === true });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    case 'skill-inventory':
    case 'skill-import': {
      const roots = splitCsv(args.from);
      if (!roots.length || typeof args['project-dir'] !== 'string') throw new Error('--from and --project-dir are required');
      const project = projectIdentity(args['project-dir']);
      const report = importApprovedSkills(store, project, directoryInventory(roots), {
        apply: cmd === 'skill-import' && !args['dry-run'], allow: typeof args['allow-file'] === 'string'
          ? fs.readFileSync(args['allow-file'], 'utf8').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
          : splitCsv(args.allow)
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    case 'restore-verified-skill': {
      if (typeof args.id !== 'string' || typeof args.to !== 'string') throw new Error('--id and --to are required');
      console.log(JSON.stringify(restoreVerifiedSkill(store, args.id, args.to), null, 2));
      return;
    }

    case 'catalog': {
      const cat = buildCatalog(store, { compact: true });
      console.log(JSON.stringify(cat, null, args.compact ? 0 : 2));
      return;
    }

    case 'resolve': {
      const query = args.query || args._.slice(1).join(' ');
      if (!query) {
        console.error('Usage: memory-cards-ext resolve --query "..." [--plane agent|user_decision|knowledge] [--project name] [--pack name] [--budget 4000]');
        process.exit(1);
      }
      const res = store.resolve(query, {
        plane: args.plane,
        kind: args.kind,
        domain: args.domain,
        project: args.project,
        pack: args.pack,
        budgetBytes: args.budget ? Number(args.budget) : DEFAULT_BUDGET_BYTES
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case 'get': {
      const id = args.id || args._[1];
      const card = store.getCard(id);
      if (!card) {
        console.error(`Card not found: ${id}`);
        process.exit(1);
      }
      console.log(JSON.stringify(card, null, 2));
      return;
    }

    case 'index-skills': {
      if (args.offload) throw new Error('Offload is disabled; use skill-inventory and skill-import to keep originals.');
      const sourceDirs = splitCsv(args.from || args.source);
      if (sourceDirs.length === 0) {
        console.error('Usage: memory-cards-ext index-skills --from <dir1,dir2> [--vault <dir>] [--offload] [--force]');
        process.exit(1);
      }
      const report = indexSkillsDirectory(store, {
        sourceDirs,
        vaultDir: args.vault,
        offload: false,
        force: Boolean(args.force),
        maxChunkBytes: args['max-chunk'] ? Number(args['max-chunk']) : 2600
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    case 'sync-skills': {
      if (args.offload) throw new Error('Offload is disabled; use skill-inventory and skill-import to keep originals.');
      const sourceDirs = splitCsv(args.from || args.source);
      const report = syncSkillsRegistry(store, {
        sourceDirs: sourceDirs.length > 0 ? sourceDirs : undefined,
        cwd: args.cwd || process.cwd(),
        vaultDir: args.vault,
        offload: Boolean(args.offload),
        force: Boolean(args.force),
        maxChunkBytes: args['max-chunk'] ? Number(args['max-chunk']) : 2600
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    case 'restore-skills': {
      const report = restoreSkillsFromVault(store, {
        skill: args.skill || args._[1],
        targetDir: args.to || args.target
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    case 'save-decision': {
      const title = args.title;
      const architecture = args.file ? fs.readFileSync(args.file, 'utf8') : args.architecture;
      if (!title || !architecture) {
        console.error('Usage: memory-cards-ext save-decision --title "..." --architecture "..." [--style "..."] [--stack "a,b"] [--rules "r1,r2"] [--project "name"]');
        process.exit(1);
      }
      const scoped = typeof args['project-dir'] === 'string' ? projectIdentity(args['project-dir']) : '';
      const card = saveUserArchitectureDecision(store, {
        title,
        style: args.style,
        architecture,
        stack: splitCsv(args.stack),
        rules: splitCsv(args.rules),
        avoid: splitCsv(args.avoid),
        project: scoped || args.project || '',
        expectedRevision: args['expected-revision'] === undefined ? undefined : Number(args['expected-revision'])
      });
      console.log(JSON.stringify({ status: 'saved', id: card.id, bytes: card.bytes, plane: card.plane, revision: card.revision }, null, 2));
      return;
    }

    case 'bind-project': {
      const project = args.project;
      const summary = args.summary;
      if (!project || !summary) {
        console.error('Usage: memory-cards-ext bind-project --project "..." --summary "..." [--style "..."] [--modules "m1,m2"] [--decisions "d1,d2"] [--requires "decision/arch-..."]');
        process.exit(1);
      }
      const out = bindProjectArchitecture(store, {
        project,
        summary,
        style: args.style,
        modules: splitCsv(args.modules),
        decisions: splitCsv(args.decisions),
        requiresDecisions: splitCsv(args.requires)
      });
      console.log(JSON.stringify({ status: 'bound', id: out.card.id, binding: out.binding }, null, 2));
      return;
    }

    case 'project-brief': {
      const target = args.project || args.cwd || process.cwd();
      const brief = getProjectBrief(store, target, {
        isCwd: !args.project,
        budgetBytes: args.budget ? Number(args.budget) : 2500
      });
      console.log(JSON.stringify(brief, null, 2));
      return;
    }

    case 'ingest-docs': {
      const inputPath = args.from || args.input;
      const pack = args.pack;
      if (!inputPath || !pack) {
        console.error('Usage: memory-cards-ext ingest-docs --from <file_or_dir> --pack <pack-name> [--domain knowledge]');
        process.exit(1);
      }
      const report = ingestTechnicalDocs(store, {
        inputPath,
        pack,
        domain: args.domain || 'knowledge',
        maxChunkBytes: args['max-chunk'] ? Number(args['max-chunk']) : 2600
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    case 'export-pack': {
      const pack = args.pack;
      const out = args.out;
      if (!pack) {
        console.error('Usage: memory-cards-ext export-pack --pack <pack-name> [--out file.mcpack.json]');
        process.exit(1);
      }
      const res = exportKnowledgePack(store, pack, out);
      console.log(JSON.stringify({ pack: res.pack, cardCount: res.cardCount, linkCount: res.linkCount, bytes: res.bytes, outFilePath: res.outFilePath }, null, 2));
      return;
    }

    case 'validate-pack': {
      const file = args.file || args._[1];
      if (!file) {
        console.error('Usage: memory-cards-ext validate-pack --file <pack.mcpack.json> [--max-bytes 4000]');
        process.exit(1);
      }
      const report = validateKnowledgePack(path.resolve(file), {
        maxCardBytes: args['max-bytes'] ? Number(args['max-bytes']) : DEFAULT_BUDGET_BYTES
      });
      console.log(JSON.stringify(report, null, 2));
      if (!report.valid) process.exit(1);
      return;
    }

    case 'mount-pack': {
      const file = args.file || args._[1];
      if (!file) {
        console.error('Usage: memory-cards-ext mount-pack --file <pack.mcpack.json>');
        process.exit(1);
      }
      const res = mountKnowledgePack(store, path.resolve(file));
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    default: {
      console.log([
        `memory-cards-ext v${PACKAGE_VERSION} (zero-dependency Gentle Shell & multi-agent CLI)`,
        '',
        'Commands:',
        `  install         Idempotent multi-agent wiring (${SUPPORTED_TARGETS.join(',')}) for gentle-ai communitytool`,
        '  uninstall       Cleanly remove memory-cards entries from target agent configs',
        '  --version       Print CLI version',
        '  export-team-decisions   Preview or explicitly export reviewed worktree decisions',
        '  import-team-decisions   Verify and opt in to a local team-decision handoff',
        '  skill-inventory   Preview IDs for explicit directories and a worktree',
        '  skill-import      Copy only approved skill IDs without changing originals',
        '  restore-verified-skill  Verify and copy an imported snapshot to a new folder',
        '  catalog         Emit compact JSON routing table (agent_skills, user_decisions, knowledge_packs)',
        '  resolve         Deterministic BM25 + DAG resolution (<= 4,000 B budget)',
        '  get             Fetch a single card by exact ID',
        '  index-skills    Index skills into Memory Cards + Vault (preserves scripts/assets; --offload removes loose autoload)',
        '  sync-skills     Delta-only skill sync using manifest.json (sha256 + mtimeMs, < 5 ms fast-path)',
        '  restore-skills  Rollback: restore offloaded skills from Vault back to their original autoload directories',
        '  save-decision   Save a personal user architecture decision (plane: user_decision)',
        '  bind-project    Bind a project to its planned architecture for auto-injection on session start',
        '  project-brief   Emit the compact project architecture brief for a project or cwd',
        '  ingest-docs     Convert technical docs/playbooks into a RAG-less linked knowledge pack',
        '  export-pack     Export a portable .mcpack.json brain for dedicated agents (e.g., WhatsApp support)',
        '  validate-pack   Validate a .mcpack.json pack (schema, <= 4 KB budgets, link integrity, DAG acyclicity, checksum)',
        '  mount-pack      Validate and mount a .mcpack.json brain into this Memory Cards store'
      ].join('\n'));
    }
  }
}

main();
