![Memory Cards. Un cerebro envía tarjetas de conocimiento a varios agentes conectados.](assets/memory-cards.webp)

# Memory Cards

Memoria procedimental local para agentes y herramientas de desarrollo. Guarda procedimientos por tema, recupera una versión específica y resuelve consultas en lenguaje natural con SQLite FTS5. Un solo ejecutable expone el mismo núcleo mediante **MCP por stdio** y **CLI con JSON**.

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

La flecha conceptual va del origen al destino para `requires` y `extends`. El panel lateral distingue ambos sentidos. `related` expresa una asociación simétrica. Los enlaces describen el mapa actual del banco y todavía no expanden las dependencias en `memory_resolve`.

## Conectar un agente

En cualquier cliente compatible con MCP stdio, configura el ejecutable y el argumento `mcp`. Este es un ejemplo para clientes que usan la clave `mcpServers`. Adapta la ruta y el formato a tu cliente.

```json
{"mcpServers":{"memory-cards":{"command":"/ruta/absoluta/memory-cards","args":["-db","/ruta/absoluta/cards.db","mcp"]}}}
```

| Herramienta MCP | CLI | Uso |
| --- | --- | --- |
| memory_resolve | resolve | Buscar por intención y proyecto opcional. |
| memory_get_card | get | Leer por ID y versión opcional. |
| memory_upsert_card | save | Guardar un procedimiento aprobado con control de versión. |

Un cliente con ejecución de procesos también puede escribir un objeto JSON en stdin de la CLI y leer el resultado JSON de stdout. Los errores de CLI se envían a stderr con código de salida distinto de cero.

## Contrato del prototipo

- Un proyecto vacío identifica el estándar personal. Se puede crear otro ID con el mismo tema y un proyecto concreto. La resolución prioriza la variante de ese proyecto e incluye los términos de activación de la tarjeta personal. El alcance organiza la búsqueda. Los clientes locales con acceso a la misma base pueden consultar por ID.
- Una creación usa expected_version 0. Una edición conserva ID, tema y proyecto e indica la versión vigente. operation_id permite repetir una escritura con la misma carga y recuperar la revisión resultante.
- La búsqueda es léxica. Si coincide un tema devuelve resolved, si hay varios devuelve hasta tres candidatos, y si falta coincidencia devuelve no_match. Un presupuesto insuficiente devuelve budget_exceeded. El presupuesto limita la tarjeta serializada en bytes UTF-8 y por defecto vale 4000; los metadatos de la respuesta se envían aparte.
- backup crea un destino nuevo con la API de respaldo de SQLite mientras la base está abierta. El respaldo es una operación de mantenimiento de la CLI.
- La primera entrega cubre persistencia, historial, especialización por proyecto, recuperación básica y respaldo. La [arquitectura](docs/Memory-Cards-Arquitectura-v2.txt) describe también las próximas entregas de curación, verificación, dependencias entre tarjetas, calibración del ranking y editor visual.
