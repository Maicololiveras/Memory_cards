# Cómo funciona Memory Cards v0.2.0 (Guía Visual y Ejemplos)

Memory Cards convierte skills largas, decisiones personales de arquitectura y documentación técnica en **tarjetas atómicas deterministas (`<= 4,000 B`)** servidas en proceso dentro de Gentle Shell, sin embeddings, sin bases vectoriales y sin procesos MCP stdio por sesión.

---

## 1. Antes vs. Después en Gentle Shell

![Comparación animada: Skills sueltas vs Memory Cards v0.2.0](../assets/memory-cards-flow.svg)

En lugar de inyectar todas las skills en `<available_skills>` en cada turno, el plugin intercepta el hook `before_agent_start`:

```mermaid
sequenceDiagram
    participant U as Usuario
    participant GS as Gentle Shell (Pi)
    participant MC as Memory Cards Extension
    participant V as Vault + store.json

    U->>GS: Envía mensaje / tarea
    GS->>MC: before_agent_start(event, ctx)
    MC->>V: stat(SKILL.md) vs manifest.json
    alt Sin cambios en disco
        V-->>MC: Fast-Path (< 5 ms) · 0 re-indexado
    else Skill nueva o modificada
        V-->>MC: Delta-Only -> Vault + tarjetas H2
    end
    MC->>GS: Deja solo 1 skill (memory-cards, 897 B) + project-brief precalculado
    GS->>MC: memory_cards_resolve(query, plane?)
    MC-->>GS: Subgrafo exacto (<= 4,000 B) + rutas a scripts en Vault
```

---

## 2. Arquitectura de Tres Planos

![Arquitectura animada de los tres planos de Memory Cards v0.2.0](../assets/three-planes-architecture.svg)

| Plano | Dueño | Qué guarda | Cómo se activa |
| --- | --- | --- | --- |
| `agent` | Agente | Skills indexadas en chunks H2 + rutas a scripts ejecutables preservados en Vault | `memory_cards_resolve(query, plane="agent")` |
| `user_decision` | Usuario | Estándares personales de arquitectura (`save-decision`) y bindings por proyecto (`bind-project`) | Auto-inyectado en `session_start` / `before_agent_start` (`<= 2,500 B`) sin escanear código |
| `knowledge` | Usuario / Equipo | Documentación técnica o playbooks convertidos a tarjetas enlazadas + packs portables `.mcpack.json` | `memory_cards_resolve(query, plane="knowledge", pack="...")` sin RAG |

---

## 3. Sincronización por Delta (`manifest.json`) y Rollback

![Ciclo animado de manifest.json fast-path y rollback](../assets/delta-sync-fastpath.svg)

### Ejemplo 1 · Indexar skills y verificar el *fast-path* (< 5 ms)

```sh
# 1) Primera sincronización: copia scripts intactos a ~/.memory-cards/skills-vault/ y quita skills sueltas de autoload
node bin/memory-cards-ext.mjs sync-skills --from ~/.gentle-shell/skills --offload

# 2) Segunda ejecución sin cambios: fastPath: true en < 5 ms
node bin/memory-cards-ext.mjs sync-skills --from ~/.gentle-shell/skills
```

Salida real esperada en la segunda ejecución:

```json
{
  "fastPath": true,
  "elapsedMs": 0.42,
  "added": [],
  "updated": [],
  "skipped": ["impeccable", "modern-web-guidance", "gemini-frontend-design", "frontend-design"],
  "indexedCount": 0
}
```

### Ejemplo 2 · Rollback seguro con `restore-skills`

Si alguna vez quieres devolver todas (o una sola) skill desde el Vault a su carpeta original:

```sh
# Restaurar todas las skills
node bin/memory-cards-ext.mjs restore-skills

# O restaurar solo una skill específica
node bin/memory-cards-ext.mjs restore-skills --skill impeccable
```

---

## 4. Plano `user_decision`: Arquitectura planificada al abrir un proyecto

```sh
# 1) Guardar tu estándar personal (owner: user)
node bin/memory-cards-ext.mjs save-decision \
  --title "Hexagonal Zero-Deps" \
  --style "hexagonal" \
  --stack "TypeScript,Node ESM,SQLite" \
  --architecture "Separar núcleo de dominio, puertos y adaptadores ligeros sin procesos MCP stdio." \
  --rules "Sin dependencias externas en runtime,Módulos menores a 300 LOC"

# 2) Vincular el proyecto a esa decisión
node bin/memory-cards-ext.mjs bind-project \
  --project "mi-saas" \
  --summary "Monolito modular hexagonal con adaptador de WhatsApp." \
  --modules "core/ventas,adapters/whatsapp,infra/sqlite" \
  --requires "decision/arch-hexagonal-zero-deps"

# 3) Comprobar el brief precalculado (<= 2,500 B)
node bin/memory-cards-ext.mjs project-brief --project "mi-saas"
```

Al abrir `mi-saas` en Gentle Shell, `session_start` y `before_agent_start` leen el brief ya precalculado desde memoria (sin leer archivos de código ni correr linters).

---

## 5. Plano `knowledge`: Cerebros portables `.mcpack.json` sin RAG

```sh
# 1) Ingerir documentación Markdown/TXT en tarjetas atómicas enlazadas por DAG
node bin/memory-cards-ext.mjs ingest-docs --from ./docs-ventas --pack whatsapp-ventas --domain ventas

# 2) Exportar pack portable para un agente dedicado
node bin/memory-cards-ext.mjs export-pack --pack whatsapp-ventas --out whatsapp-ventas.mcpack.json

# 3) Validar esquema, presupuesto <= 4 KB, enlaces, aciclicidad DAG y checksum
node bin/memory-cards-ext.mjs validate-pack --file whatsapp-ventas.mcpack.json

# 4) Montar el pack en el agente destino
node bin/memory-cards-ext.mjs mount-pack --file whatsapp-ventas.mcpack.json
```

Ejemplo de validación (`validate-pack`):

```json
{
  "valid": true,
  "pack": "whatsapp-ventas",
  "stats": {
    "cardCount": 5,
    "linkCount": 4,
    "maxCardBytesFound": 312,
    "totalCardBytes": 1180,
    "checksumValid": true
  },
  "errors": [],
  "warnings": []
}
```
