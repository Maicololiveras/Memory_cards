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

## Comparación del subgrafo en una consulta

Linux amd64, mismo equipo y arnés aplicado a ambas versiones. Resolve usa 100 muestras por fila y Revisions 1.000 escrituras de aproximadamente 1 KiB. Percentiles en microsegundos.

| Camino | f992cca p50 | f992cca p95 | PR 2 p50 | PR 2 p95 |
|---|---:|---:|---:|---:|
| Resolve/idle/warm | 648.0 | 781.0 | 783.0 | 924.0 |
| Resolve/idle/fresh-pool | 966.0 | 1424 | 1057 | 1504 |
| Resolve/idle/cli-start | 5335 | 10557 | 4844 | 6190 |
| Resolve/idle/mcp-start | 8892 | 12747 | 8140 | 11028 |
| Resolve/writer/warm | 525.0 | 753.0 | 676.0 | 962.0 |
| Resolve/writer/fresh-pool | 940.0 | 1193 | 1117 | 1415 |
| Resolve/writer/cli-start | 4655 | 6133 | 4760 | 5822 |
| Resolve/writer/mcp-start | 9014 | 11958 | 8700 | 13338 |
| ConnectedResolve | 2904 | 5279 | 1391 | 1881 |
| Revisions | 235.0 | 397.0 | 212.0 | 371.0 |

El banco conectado contiene un árbol de 64 tarjetas. El resolver entrega las 63 dependencias en cada muestra. La consulta recursiva reduce el p95 en este escenario, aunque añade coste al escenario caliente sin enlaces. El archivo consolidado tras wal_checkpoint(TRUNCATE) ocupó 1.474.560 bytes en ambas versiones. Las cifras son una corrida local y no representan límites de CI.

Para repetir usa el arnés de este PR en ambos checkouts: BenchmarkResolve y BenchmarkConnectedResolve con -benchtime=100x; BenchmarkRevisions con -benchtime=1000x.

### Retorno temprano y raíz sin enlaces

Al seleccionar la raíz, una lectura trae su cuerpo y comprueba las dos direcciones de card_links. Si el cuerpo excede el presupuesto, el resultado identifica la raíz como ausente. Una raíz aislada que cabe se entrega inmediatamente. La consulta recursiva queda reservada para raíces admitidas con enlaces.

| Camino (ms) | PR 2 anterior p50 / p95 | PR 2 actualizado p50 / p95 |
|---|---:|---:|
| Resolve/idle/warm, banco de 200 tarjetas | 0,783 / 0,924 | 0,449 / 0,690 |
| ConnectedResolve, árbol de 64 tarjetas | 1,391 / 1,881 | 1,431 / 1,670 |

Una corrida Linux amd64, 100 muestras por escenario, mismo arnés y equipo. Los percentiles pueden variar entre corridas.

## Decisor por evidencia de activación

El 55 % descrito en la calibración anterior corresponde a f992cca. El nuevo decisor conserva el orden BM25 y compara la cobertura de tokens en títulos y frases de activación, incluidas las variantes del tema que coinciden dentro del alcance. Si un rival activa términos adicionales con evidencia suficiente, el agente recibe candidatos. Cuando la cobertura coincide se consulta un margen secundario del 20 %. El conjunto versionado conserva 25/25 en primera posición, entre tres y en selección automática, 3/3 abstenciones, 2/2 ambigüedades y 0/4 requisitos omitidos. Las pruebas de borde usan intenciones distintas del corpus. La generalización a sesiones de agentes sigue pendiente de evaluación.

En la comparación de cobertura, las tildes españolas compuestas y descompuestas se normalizan antes de separar palabras. Un rival con un único término coincidente y menos del 20 % del BM25 del líder se descarta como ruido.
