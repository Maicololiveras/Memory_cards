# Memory Cards v0.2.0 — Gentle Shell Extension & Three-Plane Brain

> Para diagramas animados, flujos Mermaid y ejemplos paso a paso con salidas reales, consulta [`docs/HOW-IT-WORKS.md`](./HOW-IT-WORKS.md).

![Arquitectura animada de los tres planos de Memory Cards v0.2.0](../assets/three-planes-architecture.svg)

## What v0.2.0 adds on top of `v0.1.0`

1. **Native Gentle Shell Extension (`extensions/memory-cards.ts`) + Runtime `skill-registry` Interception**
   - Hooks directly into Gentle Shell's `before_agent_start` and `session_start` lifecycle (`lib/runtime-interceptor.mjs`).
   - Collapses `systemPromptOptions.skills` down to **1 ultra-compact skill** (`skills/memory-cards/SKILL.md`, ~897 B: *por qué / para qué / cómo*) and strips `<!-- gentle-pi effective skills begin/end -->` so loose skills never bloat `<available_skills>` or `appendSystemPrompt`.
   - Zero external dependencies and zero persistent stdio MCP child processes (eliminating `N x M` RAM amplification on 8 GB RAM machines).
2. **Delta-Only Skills Vault + `manifest.json` Fast-Path (< 5 ms) & Rollback**
   - Tracks every skill in `~/.memory-cards/manifest.json` (`sha256` + `mtimeMs` + `size` + `originalDir` + `vaultPath` + `cardIds`).
   - `sync-skills` / `before_agent_start` exits in **< 5 ms** when nothing changed on disk, and re-indexes **only the delta** when a new or modified skill arrives.
   - `restore-skills` (CLI, command `memory-cards:restore`, or tool `memory_cards_restore_skills`) restores offloaded skills from `~/.memory-cards/skills-vault/<skill>/` back to their original autoload directories.
3. **Performance Hardening (Windows 8 GB RAM)**
   - In-memory store cache (`getCachedStore`) invalidated automatically by `store.json`'s `mtimeMs:size`.
   - Lazy dynamic `import()` inside `extensions/memory-cards.ts` so cold startup avoids loading heavy/write modules.
   - Precomputed `project-brief` and `catalog-summary` persisted on `save()` for `< 5 ms` `session_start` / `before_agent_start` injection.
   - Windows-safe path resolution using `fileURLToPath(import.meta.url)` and `pathToFileURL(...)`.
4. **User Decisions & Project Architecture Plane (`plane: "user_decision"`)**
   - `save-decision` stores reusable personal architecture standards (`owner: "user"`).
   - `bind-project` links a project directly to its planned architecture + personal decisions so opening the project immediately injects the blueprint (`<= 2,500 B`) without scanning or running code.
5. **RAG-less Technical Docs, `.mcpack.json` Brains & `validate-pack` (`plane: "knowledge"`)**
   - `ingest-docs --from ./docs --pack whatsapp-ventas` converts scattered docs into atomic linked Memory Cards (zero embeddings, zero vector DB).
   - `export-pack --pack whatsapp-ventas --out whatsapp-ventas.mcpack.json` produces a portable brain for dedicated agents.
   - `validate-pack --file whatsapp-ventas.mcpack.json` verifies schema, `<= 4,000 B` per-card budgets, link referential integrity, DAG acyclicity on `requires`/`extends`, and checksum before mounting via `mount-pack`.
6. **Reproducible A/B Benchmark**
   - Run `npm run bench` to compare Direct Skills vs. Memory Cards on the 4-design-skill (~47 KB `SKILL.md` + 284 auxiliary files) fixture (76.0% context savings, 4/4 Top-1 accuracy, 4/4 abstention).
