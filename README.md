![Memory Cards. Un cerebro envía tarjetas de conocimiento a varios agentes conectados.](assets/memory-cards.webp)

# Memory Cards

Memoria procedimental local para agentes y herramientas de desarrollo. Guarda procedimientos por tema, recupera una versión específica y resuelve consultas en lenguaje natural con SQLite FTS5. Un solo ejecutable expone el mismo núcleo mediante **MCP por stdio** y **CLI con JSON**, y desde **v0.2.0** incluye además una **extensión nativa para Gentle Shell sin dependencias externas**.

![Simulación animada 3D: el agente consulta, el cerebro piensa con sinapsis eléctricas y entrega la tarjeta exacta](assets/memory-cards-hero-brain.svg)

## Cómo funciona (vista rápida animada)

![Comparación animada: Skills sueltas vs Memory Cards v0.2.0 en Gentle Shell](assets/memory-cards-flow.svg)

| Métrica (escenario 4 skills de diseño: ~47 KB + 284 archivos) | Skills sueltas | Memory Cards v0.2.0 |
| --- | --- | --- |
| Skills activas en `<available_skills>` | 4 (~47 KB + overhead fijo) | **1 (`memory-cards`, 897 B)** |
| Consumo en sesión mixta (8 turnos) | 59,329 B (~14,832 tokens) | **14,229 B (~3,557 tokens · -76.0%)** |
| Precisión Top-1 / Abstención fuera de dominio | — | **4/4 Top-1 · 4/4 abstención** |
| Scripts y archivos auxiliares preservados | En autoload | **284/284 intactos en Vault** |
| Procesos MCP stdio por agente | `N x M` | **0 (en proceso)** |

Consulta la **[Guía Visual Paso a Paso (`docs/HOW-IT-WORKS.md`)](docs/HOW-IT-WORKS.md)** para ver todos los ejemplos de entrada/salida y flujos detallados.

## Arquitectura de tres planos (v0.2.0)

![Arquitectura animada de los tres planos de Memory Cards v0.2.0](assets/three-planes-architecture.svg)

Memory Cards `v0.2.0` añade una extensión en proceso (`extensions/memory-cards.ts`) con **cero dependencias externas** y **cero subprocesos MCP stdio** (optimizada para Windows 8 GB RAM), diseñada para interceptar el `skill-registry` en runtime y operar tres planos separados:

1. **Intercepción en runtime del `skill-registry` (`before_agent_start` + `session_start`)**:
   - Sincroniza skills solo por delta mediante `~/.memory-cards/manifest.json` (`sha256` + `mtimeMs` + `size`) con *fast-path* **< 5 ms** cuando no hubo cambios en disco.
   - Colapsa `systemPromptOptions.skills` a **1 sola skill ultra-compacta** (`skills/memory-cards/SKILL.md`: *por qué / para qué / cómo*) y limpia el bloque `<!-- gentle-pi effective skills begin/end -->`.
   - Conserva intactos todos los scripts y assets en `~/.memory-cards/skills-vault/<skill>/` y ofrece rollback con `restore-skills` (CLI, comando `memory-cards:restore` o tool `memory_cards_restore_skills`).
2. **Plano `user_decision` (decisiones personales y arquitectura de proyecto)**:
   - `save-decision` guarda estándares personales reutilizables (`owner: "user"`).
   - `bind-project` vincula un proyecto a su arquitectura planificada y precalcula `project-brief` + `catalog-summary` al guardar, inyectándolos al instante al abrir el proyecto sin leer ni ejecutar código.
3. **Plano `knowledge` sin RAG y validación de packs (`.mcpack.json`)**:
   - `ingest-docs` convierte documentación técnica o playbooks en tarjetas atómicas (`<= 4,000 B`) enlazadas por DAG sin embeddings ni base vectorial.
   - `export-pack`, `validate-pack` (esquema, presupuesto `<= 4 KB`, integridad referencial, aciclicidad DAG en `requires`/`extends` y checksum) y `mount-pack` permiten montar cerebros portables en agentes dedicados.

### Sincronización por delta (`manifest.json`) y rollback

![Ciclo animado de manifest.json fast-path menor a 5 ms y rollback restore-skills](assets/delta-sync-fastpath.svg)

```mermaid
flowchart LR
    A["before_agent_start"] --> B{"manifest.json<br/>(mtimeMs + size)"}
    B -- "Sin cambios" --> C["Fast-Path &lt; 5 ms<br/>0 re-indexado"]
    B -- "Skill nueva o editada" --> D["Delta-Only<br/>sha256 + H2 chunks + Vault"]
    C --> E["1 sola skill (897 B)<br/>+ project-brief precalculado"]
    D --> E
    E --> F["memory_cards_resolve<br/>BM25 + DAG &lt;= 4,000 B"]
    D -. "restore-skills" .-> A
```

### Comandos principales de la extensión (Node.js 18+)

```sh
# Pruebas unitarias (9/9) y benchmark A/B reproducible
npm test
npm run bench

# Sincronización delta-only + offload al Vault (y rollback completo si lo necesitas)
node bin/memory-cards-ext.mjs sync-skills --from ~/.gentle-shell/skills --offload
node bin/memory-cards-ext.mjs restore-skills

# Arquitectura personal + binding por proyecto
node bin/memory-cards-ext.mjs save-decision --title "Hexagonal Zero-Deps" --architecture "Núcleo limpio sin bloat"
node bin/memory-cards-ext.mjs bind-project --project mi-app --summary "Monolito modular" --requires decision/arch-hexagonal-zero-deps
node bin/memory-cards-ext.mjs project-brief --project mi-app

# Packs de conocimiento sin RAG (.mcpack.json)
node bin/memory-cards-ext.mjs ingest-docs --from ./docs --pack soporte
node bin/memory-cards-ext.mjs export-pack --pack soporte --out soporte.mcpack.json
node bin/memory-cards-ext.mjs validate-pack --file soporte.mcpack.json
node bin/memory-cards-ext.mjs mount-pack --file soporte.mcpack.json
```

Consulta también [`docs/HOW-IT-WORKS.md`](docs/HOW-IT-WORKS.md) y [`docs/MIGRATION-v0.2.0.md`](docs/MIGRATION-v0.2.0.md).

## Instalar un ejecutable (núcleo Go + SQLite FTS5)

Descarga el binario de tu plataforma y `checksums.txt` de la **misma versión** en [GitHub Releases](https://github.com/Maicololiveras/Memory_cards/releases).

| Plataforma | Archivo |
| --- | --- |
| Windows x64 | `memory-cards-windows-amd64.exe` |
| Linux x64 | `memory-cards-linux-amd64` |
| macOS Apple Silicon | `memory-cards-darwin-arm64` |

Compara el hash del archivo con su línea en `checksums.txt`. En PowerShell usa `Get-FileHash .\memory-cards-windows-amd64.exe -Algorithm SHA256`. En Linux usa `sha256sum <archivo>`. En macOS usa `shasum -a 256 <archivo>`. En Unix aplica `chmod +x <archivo>`. Ejecuta el binario con `self-test --json` y comprueba que devuelve `"passed": true`.

Para publicar una versión, sube un tag como `v0.2.0` o ejecuta **Release** manualmente indicando un tag existente. Una rama como `release/v0.2.0-rc.1` publica una versión candidata para revisión.

## Compilar y probar

Desde la raíz del repositorio, con Go 1.25 o superior:

```sh
go build -o bin/memory-cards ./cmd/memory-cards
go test ./...
python tests/smoke.py bin/memory-cards
```

En Windows usa `bin/memory-cards.exe` en el comando de compilación y en la prueba. Python se usa únicamente para la prueba de interoperabilidad. El ejecutable incorpora SQLite.

## Primera tarjeta desde la CLI

Guarda este JSON en `card.json`:

```json
{"id":"wpf-command","topic":"wpf/command","project":"","title":"Diagnosticar un comando WPF","triggers":"botón deshabilitado comando inactivo CanExecute","procedure":"Sigue el binding hasta el ViewModel, localiza CanExecute y verifica cuándo se reevalúa.","expected_version":0,"operation_id":"example-001"}
```

En una terminal POSIX:

```sh
bin/memory-cards save < card.json
echo '{"intent":"botón deshabilitado"}' | bin/memory-cards resolve
echo '{"id":"wpf-command","version":1}' | bin/memory-cards get
echo '{"path":"respaldo.db"}' | bin/memory-cards backup
```

En PowerShell:

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Get-Content -Raw -Encoding UTF8 card.json | .\bin\memory-cards.exe save
'{"intent":"botón deshabilitado"}' | .\bin\memory-cards.exe resolve
```

Elige una base compartida entre clientes con `MEMORY_CARDS_DB` o con `-db RUTA` antes del subcomando. Por defecto se usa `memory-cards/cards.db` dentro del directorio de configuración del usuario. Para abrir un respaldo, usa `-db` con la ruta de la copia.

## Explorar el banco de tarjetas

Ejecuta `memory-cards panel` y abre la dirección local que imprime. Para elegir el banco utiliza `memory-cards -db RUTA panel`. El visor dibuja en memoria las tarjetas y las relaciones almacenadas en SQLite. La interfaz está integrada en el ejecutable y funciona sin conexión. Un banco vacío muestra el estado vacío.

Cada punto representa una tarjeta. El color identifica la familia del tema (antes de la primera barra) y el tamaño refleja cuántas relaciones tiene. Usa la rueda para acercarte, arrastra para recorrer la red y selecciona una tarjeta para leer su procedimiento y navegar a sus vecinas. El buscador también permite seleccionar por teclado. Pulsa **Actualizar** para ver escrituras de otros agentes.

Para conectar dos tarjetas existentes, envía este JSON por stdin a `memory-cards link` o como argumentos de la herramienta MCP `memory_link_cards`:

```json
{"source":"diagnosticar-comando","target":"seguir-binding","relation":"requires"}
```

La flecha conceptual va del origen al destino para `requires` y `extends`. El panel lateral distingue ambos sentidos. `related` expresa una asociación simétrica. El resolver expande los enlaces dirigidos en la misma lectura consistente del banco.

## Conectar un agente (MCP stdio)

En cualquier cliente compatible con MCP stdio, configura el ejecutable y el argumento `mcp`. Este es un ejemplo para clientes que usan la clave `mcpServers`. Adapta la ruta y el formato a tu cliente.

```json
{"mcpServers":{"memory-cards":{"command":"/ruta/absoluta/memory-cards","args":["-db","/ruta/absoluta/cards.db","mcp"]}}}
```

| Herramienta MCP | CLI | Uso |
| --- | --- | --- |
| memory_resolve | resolve | Buscar por intención y proyecto opcional. |
| memory_verify_card | verify | Verificar una versión concreta con evidencia. |
| memory_link_cards | link | Registrar una relación. |
| memory_get_card | get | Leer por ID y versión opcional. |
| memory_upsert_card | save | Guardar un procedimiento aprobado con control de versión. |

Un cliente con ejecución de procesos también puede escribir un objeto JSON en stdin de la CLI y leer el resultado JSON de stdout. Los errores de CLI se envían a stderr con código de salida distinto de cero.

## Contrato del prototipo

- Un proyecto vacío identifica el estándar personal. Se puede crear otro ID con el mismo tema y un proyecto concreto. La resolución prioriza la variante de ese proyecto e incluye los términos de activación de la tarjeta personal. El alcance organiza la búsqueda. Los clientes locales con acceso a la misma base pueden consultar por ID.
- Una creación usa expected_version 0. Una edición conserva ID, tema y proyecto e indica la versión vigente. operation_id permite repetir una escritura con la misma carga y recuperar la revisión resultante.
- Las tarjetas preexistentes migran como publicadas y pendientes de verificación. La fecha de edición histórica desconocida se omite. Una creación aprobada conserva el comportamiento publicado de la CLI original. Usa `origin: "inferred"` para crear un borrador o `origin: "local_correction"` junto con el proyecto para iniciar una corrección local como borrador. Una edición puede publicar explícitamente con `status: "published"`.
- `verify` recibe `{"id":"wpf-command","version":1,"evidence":"Prueba CanExecute aprobada en CI #42"}`. Verifica la versión vigente en la transacción y conserva su fecha de edición. Una edición posterior vuelve a indicar `needs_review`. La evidencia conserva el número de versión verificado.
- El resolver busca procedimientos publicados y devuelve hasta tres candidatos. Usa un suelo de puntuación de 0,000001 sobre −BM25 y contrasta qué términos de la intención aparecen en el título y las frases de activación. Si el primer candidato solo coincide en el cuerpo pero el segundo tiene evidencia de activación con al menos el 55 % del BM25 del primero, se promueve condicionalmente al segundo evaluando sus rivales; en caso contrario devuelve `no_match`. Un rival con evidencia suficiente que cubre una parte distinta de la petición produce `candidates`. Si ambos cubren los mismos términos, una ventaja inferior al 20 % también devuelve candidatos. Una búsqueda sin evidencia suficiente devuelve `no_match`.
- El presupuesto predeterminado es 4000 bytes UTF-8. Se suma la longitud exacta de `json.Marshal` de cada tarjeta incluida (raíz y dependencias únicas). IDs, envoltura, puntuación y listas de control van aparte. Si la raíz no cabe, devuelve `budget_exceeded`. Si falta un procedimiento requerido o base de especialización, devuelve `incomplete` y `missing`. El recorrido sigue hasta ocho saltos; al límite devuelve los IDs de la frontera. Los vínculos `related` solo aportan IDs opcionales.
- backup crea un destino nuevo con la API de respaldo de SQLite mientras la base está abierta. El respaldo es una operación de mantenimiento de la CLI.

Ejecuta `memory-cards self-test --json` para probar migración inicial, escritura, enlace, verificación, respaldo y resolución en un banco temporal. Consulta los [resultados y comandos de calibración](docs/entrega-2.md).

En la comparación de cobertura, las tildes españolas compuestas y descompuestas se normalizan antes de separar palabras. Un rival con un único término coincidente y menos del 20 % del BM25 del líder se descarta como ruido.
