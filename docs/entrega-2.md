# Entrega 2 · Recuperación y persistencia

## Calibración antes de cambiar pesos

30 tareas etiquetadas a mano, basadas en flujos de desarrollo, con 21 tarjetas y dos enlaces. Las consultas son ejemplos reproducibles de trabajo, sin transcripciones de usuarios ni sesiones de modelo. Se usó el mismo corpus en ambos binarios y se mantuvieron los pesos BM25 de título, activación y cuerpo en 6, 8 y 1.

| Medida | Base 4f76430 | Entrega 2 |
|---|---:|---:|
| Primera posición correcta, tareas de respuesta única | 24/25 | 25/25 |
| Respuesta única entregada automáticamente y correcta | 7/25 | 25/25 |
| Respuesta correcta entre los tres primeros | 25/25 | 25/25 |
| Abstenciones correctas | 1/3 | 3/3 |
| Ambigüedades reconocidas con ambos IDs esperados | 2/2 | 2/2 |
| Requisitos esperados omitidos de la respuesta | 4/4 | 0/4 |

Este corpus se usó durante el desarrollo. La generalización a tareas inéditas queda para una evaluación separada. El umbral filtra evidencia léxica débil y el margen usa (primero − segundo) / primero sobre puntuaciones positivas. La separación de términos técnicos conserva los guiones de --json y los puntos de v1.2. El margen se elevó al 55 %. «Corregir procedimiento o registrar evidencia» presentaba un margen del 51,4 %, mientras que «Necesito restaurar un respaldo» alcanzaba el 56,7 %. La calibración registra explícitamente los fallos de decisión incluso cuando el primer candidato está bien ordenado.

## Concurrencia y rendimiento

Se utiliza WAL, synchronous=NORMAL y un pool de 8 conexiones abiertas y 4 inactivas como máximo. En modernc, el modo immediate se aplica solo a transacciones de escritura. Graph y Resolve usan ReadOnly y leen un snapshot coherente. La prueba de concurrencia mantiene abierto un snapshot mientras se confirma una escritura. Las escrituras reservan el bloqueo antes de modificar datos; ante SQLITE_BUSY al adquirirlo hay hasta cinco intentos, con espera SQLite de 500 ms, retroceso exponencial, jitter y cancelación.

Linux amd64, Go 1.25, AMD EPYC 9V74, 200 tarjetas y 100 muestras por celda. Valores en milisegundos. Con carga se modifica repetidamente una tarjeta desde otra goroutine. Pool nuevo significa caché de páginas de SQLite nueva; el sistema operativo puede conservar páginas en memoria. Las pruebas CLI y MCP lanzan un proceso nuevo por operación. MCP incluye negociación, llamada y cierre de la sesión.

| Camino | p50 sin escritor | p95 sin escritor | p50 con escritor | p95 con escritor |
|---|---:|---:|---:|---:|
| Resolve con pool caliente | 0,604 | 1,128 | 0,560 | 0,848 |
| Resolve con pool nuevo | 0,965 | 3,051 | 0,980 | 1,753 |
| Arranque CLI y Resolve | 6,251 | 16,095 | 4,968 | 7,695 |
| Arranque MCP y Resolve | 9,706 | 13,915 | 8,999 | 12,377 |

Con 100 revisiones de un procedimiento de aproximadamente 1 KiB, el archivo consolidado ocupó 225.280 bytes. El crecimiento medio sobre el esquema vacío fue de 1.556 bytes por revisión. Los percentiles dependen del equipo y de la carga. La matriz CI hace una corrida corta de compatibilidad.

Se compararon tres configuraciones sobre la misma consulta caliente. El p95 fue de 0,644 ms con la configuración seleccionada, 0,655 ms con temp_store=MEMORY y 0,762 ms con mmap_size=64 MiB. Se conserva temp_store por defecto y mmap_size=0. Las pruebas nativas ejercitan respaldo, reapertura, cierre y limpieza del directorio temporal también con la variante mapeada.

## Reproducción

Desde la raíz del repositorio después de compilar el binario:

```sh
go build -o bin/memory-cards ./cmd/memory-cards
bin/memory-cards self-test --json
python tests/calibration/run.py bin/memory-cards --check
MEMORY_CARDS_BIN="$PWD/bin/memory-cards" go test ./tests/perf -run '^$' -bench . -benchtime=100x
```

En PowerShell selecciona el binario para el benchmark con `$env:MEMORY_CARDS_BIN=(Resolve-Path .\bin\memory-cards.exe).Path`. Para reproducir la base, compila 4f76430 en otro checkout y pasa su ejecutable al mismo script de calibración sin --check. Los archivos cards.tsv y tasks.tsv versionan el corpus y sus respuestas esperadas.
