---
name: memory-cards
description: Router determinista de skills, decisiones de arquitectura y packs sin RAG (<= 4 KB). Úsalo antes de diseño/UI, arquitectura, rendimiento o docs de dominio.
---

# Memory Cards

- **Por qué:** Sustituye decenas de skills sueltas y RAG por tarjetas atómicas (`<= 4 KB`) con scripts ejecutables preservados intactos en Vault.
- **Para qué:** Opera 3 planos separados: `agent` (skills + scripts), `user_decision` (arquitectura personal y por proyecto) y `knowledge` (packs `.mcpack.json` sin vector DB).
- **Cómo:**
  1. Llama `memory_cards_resolve(query, plane?, project?, pack?)` antes de actuar.
  2. Si dudas qué existe, llama `memory_cards_catalog()`.
  3. Para profundizar en una sección (`skill/<nombre>/s1-...`), llama `memory_cards_get(id)`.
  4. Si la tarjeta incluye `vault:` o `scripts:`, ejecuta esos scripts directamente en su ruta del Vault.
