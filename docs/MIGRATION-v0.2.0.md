# Memory Cards v0.2.0 — Gentle Shell Extension & Three-Plane Brain

## What v0.2.0 adds on top of `v0.1.0`

1. **Native Gentle Shell Extension (`extensions/memory-cards.ts`) + Zero Dependencies**
   - Registers deterministic tools in-process (eliminating `N x M` stdio MCP subprocesses).
   - Auto-injects the active project's planned architecture brief (`<= 2,500 B`) on `session_start` without scanning or executing project code.
2. **Single Master Skill (`skills/memory-cards/SKILL.md`) + Skills Vault Indexer**
   - `memory-cards-ext index-skills --from ~/.gentle-shell/skills --offload` indexes all loose skills into `<= 4,000 B` H2-chunked DAG cards, moves/copies all executable scripts and auxiliary files intact to `~/.memory-cards/skills-vault/<skill>/`, and removes loose skills from autoload.
3. **User Decisions & Project Architecture Plane (`plane: "user_decision"`)**
   - `save-decision` stores reusable personal architecture standards (`owner: "user"`).
   - `bind-project` links a project directly to its planned architecture + personal decisions so opening the project immediately gives the agent the exact blueprint.
4. **RAG-less Technical Docs & Portable Dedicated-Agent Brains (`plane: "knowledge"`)**
   - `ingest-docs --from ./docs --pack whatsapp-ventas` converts scattered docs into atomic linked Memory Cards (zero embeddings, zero vector DB).
   - `export-pack --pack whatsapp-ventas --out whatsapp-ventas.mcpack.json` produces a lightweight portable brain that any dedicated agent (e.g., WhatsApp support) can mount via `mount-pack`.
5. **Reproducible A/B Benchmark**
   - Run `npm run bench` to compare Direct Skills vs. Memory Cards on the 4-design-skill (~47 KB `SKILL.md` + 284 auxiliary files) fixture.
