# Piloto de Memory Cards en Gentle Shell / Pi

## Activación explícita

Usa Node 24 para las mismas condiciones de CI. Desde el directorio raíz del proyecto en PowerShell:

```powershell
$env:MEMORY_CARDS_PROJECT_DIR = (Get-Location).Path
$env:MEMORY_CARDS_HOME = Join-Path $env:TEMP 'memory-cards-piloto'
gentle-shell
```

Instala esta rama como paquete nativo en tu perfil de prueba. La extensión no registra sus
herramientas si no está activa. Cierra la sesión y quita `MEMORY_CARDS_PROJECT_DIR` para
desactivarla. Un directorio del mismo nombre en otra ubicación no hereda decisiones ni skills.

Después del primer turno normal usa `/memory-cards:registry preview`. Esta es la lista
efectiva de Pi, incluyendo las skills predeterminadas del paquete cuando están activas
en esa sesión. Conserva el registro de Gentle Shell; sus skills base de control y las
marcadas como no invocables quedan protegidas. Ejecuta
`/memory-cards:registry import ID1,ID2` únicamente para IDs que revisaste. Una sesión
sin metadatos compatibles no intenta sustituir al host.

Para carpetas elegidas explícitamente, también puede hacerse sin iniciar el modelo:

```powershell
node bin/memory-cards-ext.mjs skill-inventory --from 'C:\mis-skills' --project-dir $env:MEMORY_CARDS_PROJECT_DIR
node bin/memory-cards-ext.mjs skill-import --from 'C:\mis-skills' --project-dir $env:MEMORY_CARDS_PROJECT_DIR --allow 'skill/ID-COPIADO'
node bin/memory-cards-ext.mjs save-decision --title 'Arquitectura de módulos' --architecture 'El dominio no depende de la interfaz.' --project-dir $env:MEMORY_CARDS_PROJECT_DIR
```

Actualizar una decisión requiere `--expected-revision N`; la primera revisión es 1.
Las decisiones de este flujo son del worktree opt-in. No se exportan, no se inyectan
automáticamente y no sobreescriben decisiones antiguas basadas solo en el nombre.

## Recuperación y verificación

Los originales se mantienen. Los snapshots se identifican por origen y huella del
árbol de archivos, no solo por el nombre; no se importan ni ejecutan enlaces ni scripts
automáticamente. Para un snapshot aprobado, usa
`restore-verified-skill --id ID --to DIRECTORIO_NUEVO`. El padre debe existir y el
destino no debe existir. Si cambias el contenido de la skill, vuelve a importar su ID.
El comando histórico `restore-skills` es solo para rescatar copias antiguas; respalda
primero y utiliza un directorio separado. El modo histórico `--offload` no está
disponible en la CLI.

Confirma en tu perfil de prueba: una skill de fábrica y una propia conservan su entrada
original; una consulta que no menciona el nombre encuentra la tarjeta correcta; una
pregunta fuera de dominio no usa ninguna; un presupuesto demasiado bajo no devuelve
una receta obligatoria incompleta como válida. Comprueba también que otra carpeta con
el mismo nombre no obtiene las decisiones. Mide tiempo real, calidad y tokens frente
al mismo caso sin Cards. La matriz automatiza Go, Node y empaquetado; no equivale a que
cada cliente de escritorio y cada modelo hayan pasado pruebas reales.

Para repetir el smoke del host sin credenciales ni red, apunta
`MEMORY_CARDS_PI_PACKAGE_DIR` a la carpeta instalada de `@earendil-works/pi-coding-agent`
(verificado con Pi 1.8.0), y ejecuta `npm run test:pi-host` desde el repositorio.
El proveedor de prueba es interno, usa un perfil temporal y comprueba una llamada
real de Pi y la visibilidad de una skill del host. Para listas grandes de importación
por CLI, `skill-import --allow-file IDs.txt` acepta un ID revisado por línea.

El banco JSON rechaza escritores concurrentes y no restablece un archivo ilegible.
Ante un bloqueo dejado por un proceso que se cerró de forma abrupta, conserva una
copia y confirma que ningún escritor sigue vivo antes de intervenir en el archivo de
bloqueo. El runtime solo lee el banco, no lo escribe durante los turnos.

Si dos fuentes aprobadas empatan, el resolver se abstiene. Si lo que encontró es un
fragmento o resumen de una skill larga, devuelve `source_required` y remite a
`SKILL.md`; no hace pasar un fragmento por el procedimiento aprobado completo.
El smoke de rendimiento del código usa 2.000 tarjetas sintéticas y 30 consultas
en caliente; verifica equivalencia de estado e IDs y no mide tokens ni tiempo de modelo.
Compáralo con `node bench/query-cache.mjs /ruta/checkout-base/lib/store.mjs`.

## Compartir decisiones aprobadas sin un servidor

`export-team-decisions --project-dir RUTA` muestra solo los IDs, títulos y revisiones
de decisiones creadas por el dueño en ese worktree. No incluye decisiones personales
por defecto, decisiones de otros proyectos ni contenido ya importado de terceros.
Después de revisar el texto, pasa `--allow ID@REV[,ID@REV] --out EQUIPO.json --apply`
al mismo comando. Sin `--apply` solo se muestra la vista previa. No se sube ni se envía
nada; comparte el archivo únicamente por el medio y con el equipo que autorizaste.
Comparte también `sourceProject` y `checksum` por un canal autenticado: el checksum
detecta alteraciones, no demuestra quién escribió el contenido.

El receptor hace `import-team-decisions --project-dir SU_RUTA --file EQUIPO.json`
para revisar. Para aceptar explícitamente, añade `--source-project ORIGEN --checksum SHA256 --apply`.
Se conserva el origen y la revisión. Una importación distinta no reemplaza la ya
aceptada. Las tarjetas del equipo aparecen como referencias, no autorizan comandos
ni sustituyen la política del host o las decisiones del dueño. La consulta sigue siendo local y por demanda.
