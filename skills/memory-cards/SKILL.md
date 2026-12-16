---
name: memory-cards
description: Master procedural brain and skill router. Use before starting UI/design, architecture, performance, technical docs, or domain-specific tasks to load only the exact Memory Cards (<= 4 KB) instead of bloating context with loose skills or RAG.
---

# Memory Cards — Single Master Skill

This is the **only** skill kept in autoload. All other skills, personal architecture decisions, project blueprints, and RAG-less knowledge packs live indexed inside Memory Cards.

## 1. Three Distinct Planes

1. **Agent Skills (`plane: "agent"`)**
   - Indexed skills (UI/design, Gentle Design, performance, testing, etc.) split into atomic `<= 4 KB` cards.
   - Executable scripts and auxiliary assets stay intact in `~/.memory-cards/skills-vault/<skill>/`.
   - When a resolved card lists `scripts:` or `vault:`, invoke those scripts directly using their exact vault path.
2. **User Decisions & Project Architecture (`plane: "user_decision"`)**
   - Authoritative personal decisions (`owner: "user"`) for how the user builds projects of a given style, plus per-project planned architectures.
   - Treat `user_decision` cards as **source of truth** — do not override them with generic defaults or waste turns scanning/running code just to rediscover the planned architecture.
   - When the user says *"guárdalo en Memory Cards / así quiero seguir trabajando para proyectos de este estilo"*, call `memory_cards_save_user_decision` (and `memory_cards_bind_project` if tied to a specific project).
3. **RAG-less Technical Docs & Dedicated Agent Brains (`plane: "knowledge"`)**
   - Technical documentation and business playbooks (e.g., product sales, objection handling, WhatsApp support) stored as linked atomic cards — zero vector DB, zero RAG.
   - When synthesizing raw documents into a knowledge pack, break concepts into `<= 3 KB` cards via `memory_cards_upsert` and link related topics (`requires`, `extends`, `related`) so any dedicated agent can mount the `.mcpack.json` and resolve exact answers deterministically.

## 2. Standard Workflow (Fast & Deterministic)

1. **Discover (if unsure what exists):** Call `memory_cards_catalog` to inspect the compact JSON routing table (`agent_skills`, `user_decisions`, `knowledge_packs`).
2. **Resolve (default):** Call `memory_cards_resolve` with a focused query and optional `plane`, `project`, or `pack`. Budget is capped at `4,000 B`.
3. **Deep-dive on demand:** If a resolved root card lists section IDs (`skill/<name>/s1-...`) or linked cards, fetch only the specific section needed via `memory_cards_get`.
4. **Execute vault code:** If the resolved skill card provides script paths in `vault:`, run those scripts directly rather than rewriting them from scratch.
