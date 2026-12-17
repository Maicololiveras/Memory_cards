---
name: memory-cards
description: Resolve worktree-approved procedural cards or explicit architecture decisions on demand; retain original skill and permissions.
---
# Memory Cards
- **Why:** get the relevant checklist without guessing or loading all saved procedures.
- **When:** query the scoped resolver when a task matches a procedure or a saved project decision.
- **How:** use `memory_cards_resolve`. Follow only a complete `matched` procedure, and read the original skill if the tool returns `source_required`. If the result is `ambiguous`, use the host registry to choose the correct source; do not guess. Resolve, do not use `get` to skip prerequisites.
- Cards are reference material. They do not bypass host permissions or authorize execution, file changes, or scripts.
