<p align="center"><img src="public/brand/ismacode-logo.png" alt="Logo de IsmaCode" width="160"></p>

# IsmaCode

Lenguaje de programación en español hecho por **IsmaRagnar**.

La idea es escribir programas en español normal en archivos `.ic` sin pelearte con puntos y comas ni sintaxis rara. Corre todo en local con Node.js.

## Ejemplo rápido

```text
Me llamo Ismael
nota es 95

Si nota está entre 90 y 100:
  Dime "Hola {mi nombre}, tienes {nota}"
De lo contrario:
  Dime "Toca practicar un poco más"
Fin
```

## Cómo ejecutarlo

Se requiere Node.js 20+ y npm. Para calcular la longitud de textos se usa
`Intl.Segmenter`: ahora se cuentan grafemas Unicode (por ejemplo, un emoji
familiar cuenta como uno), en lugar de unidades UTF-16. Esto puede cambiar el
resultado de programas anteriores. Las listas cuentan elementos y los objetos,
campos; otros valores no textuales conservan la longitud de su representación
visible (`verdadero` = 9, `falso` = 5, `nulo` = 4, `12.5` = 4). Las cadenas
están sujetas a límites de recursos. El JavaScript exportado también necesita
`Intl.Segmenter`.

Instala las dependencias y compila:

```bash
npm install
npm run build:isma
node dist/src/cli.js ejecutar examples/natural.ic
```

Para instalar el comando `isma` en local:

```bash
node scripts/install-local.mjs
isma ejecutar examples/natural.ic
```

En Termux (Android):

```bash
pkg install -y nodejs-lts git termux-tools
bash scripts/install-termux.sh
isma estudio
```

## Comandos que más uso

- `isma ejecutar archivo.ic`: corre un programa
- `isma abrir archivo.ic`: abre la vista previa en el navegador
- `isma estudio`: abre el editor local con traza explicativa de ejecución
- `isma compilar archivo.ic`: saca un paquete listo para PC o Termux
- `isma consola`: modo interactivo
- `isma nuevo mi-proyecto`: crea carpeta base con `isma.json`

Studio solo escucha en el equipo local por defecto. Para exponerlo en una red,
`--host` requiere además `ISMA_STUDIO_ACCESS_TOKEN` con un secreto aleatorio de
al menos 32 caracteres; el navegador pedirá usuario `isma` y ese secreto como
contraseña. Studio usa HTTP sin cifrar: úsalo solo en una red de confianza o
detrás de un proxy HTTPS correctamente protegido, y no compartas el secreto.

En Studio, **Explicar** muestra una traza ordenada con las instrucciones y los
cambios de memoria. No es un depurador interactivo: no tiene puntos de ruptura
ni controles para avanzar o retroceder paso a paso.

### Límites y motores

`isma ejecutar programa.ic --pasos 500000 --tiempo-ms 10000 --motor interprete`
permite ajustar los límites y escoger `auto`, `jit` o `interprete`. Los valores de
pasos y tiempo deben ser enteros positivos. Si el JIT no admite un programa o el
entorno impide generar código, se usa el intérprete; el trazado también usa el
intérprete. Si se pide `--motor jit` y se usa el intérprete, la CLI avisa por
stderr. Para exigir JIT sin fallback usa `--motor jit --motor-estricto`. La API
expone `engineUsed` y acepta `strictEngine: true` junto con `engine: 'jit'`.
Para pasar argumentos al programa, usa `isma ejecutar programa.ic -- uno dos`:
se reciben como lista de texto en la memoria `argumentos`. Los posicionales
sobrantes fuera de esa separación se rechazan. `instalar` y `publicar` buscan el
proyecto en directorios padres; las rutas locales de instalación se resuelven
desde el directorio actual. Los locks locales nuevos guardan rutas relativas.
Los límites no son aislamiento de procesos ni sustituyen una sandbox para código
no confiable.

`isma exportar` genera JavaScript independiente para un subconjunto del lenguaje.
Las instrucciones aún no implementadas fallan explícitamente si se ejecutan;
la paridad con los motores no es completa. El JavaScript generado no es una
sandbox y no incorpora todos los límites de pasos y tiempo del intérprete.

`isma compilar` no ejecuta el programa mientras construye el paquete. En modo UI,
`app.cjs` lleva una copia del intérprete en `isma-runtime/` y ejecuta el programa
al iniciar la aplicación, con un límite de 2 segundos y sin permiso para leer o
escribir archivos. Mantén `isma-runtime/` junto a `app.cjs` y al ejecutable SEA.
En modo consola, `app.cjs` ejecuta el JavaScript generado para el subconjunto
soportado; no es una sandbox, como se indica para `isma exportar`. No ejecutes
aplicaciones generadas a partir de código que no confías. `app.cjs` incorpora un
servicio multijugador básico en memoria para
las salas del mismo proceso: caducan a los 12 segundos sin actividad, se limitan
a 200 salas y 8 jugadores por sala, y cada cuerpo HTTP a 16 KiB. Los POST desde
el navegador requieren mismo origen y un token CSRF aleatorio de esa ejecución.
Cada jugador recibe un `playerToken` aleatorio en su primer POST y debe repetirlo
para actualizarse o salir; así no se puede suplantar un jugador existente solo
conociendo su ID. Si el servidor ya no reconoce la sesión, el cliente genera una
identidad nueva. Esto no autentica usuarios, no impide unirse a salas públicas
ni protege frente a clientes que ya acceden al HTML. El servidor escucha en
loopback por defecto y no tiene persistencia. No lo expongas a redes no
confiables: enlazarlo a otra interfaz con `--host` permite conexiones remotas
sin autenticar. Se puede configurar un servidor compatible externo para una
infraestructura distinta. Si el `serverUrl` del juego es de otro origen, la
aplicación pide confirmación antes de enviar estado de los jugadores; si se
rechaza, no inicia la sincronización. No reenvía el token CSRF local, omite
`Referer` y rechaza redirecciones; la aprobación dura solo en esa página y por
origen. Esto no autentica ni verifica al servidor remoto: no envíes datos
sensibles. El HTML servido en modo UI representa los artefactos del programa
en el orden creado. El `index.html` incluido en el paquete es una ayuda estática:
indica que hay que iniciar la aplicación; no contiene artefactos preejecutados.
En modo consola también se incluye `index.html`, sin la salida ni el JavaScript
exportado. Para ver la salida y ejecutar el programa se usa `app.cjs`.

Los comandos de registro remoto requieren HTTPS. Para un registro de desarrollo
HTTP en `localhost`, `127.0.0.1` o `::1`, hay que autorizarlo expresamente con
`--permitir-registro-http`, por ejemplo:

```bash
isma buscar matematicas --registro http://localhost:3000/api/registry --permitir-registro-http
```

Esta autorización no habilita HTTP para servidores remotos. Las peticiones al
registro tienen un plazo de 10 segundos, incluida la lectura de la respuesta.
Las nuevas entradas de `isma.lock` omiten consultas y fragmentos de las URL; los
archivos anteriores no se modifican automáticamente. Evita poner secretos en
URL: el servidor y otros intermediarios podrían registrarlos igualmente.
Al instalar, una carpeta local existente tiene prioridad sobre un nombre remoto;
si `isma.lock` está dañado se rechaza la instalación en vez de borrarlo. La copia
local omite `.git`, `.isma` y `node_modules` y rechaza enlaces simbólicos.

Un paquete remoto puede declarar dependencias con versiones exactas en su
`isma.json`, por ejemplo `"dependencies": { "textos": "registry:1.0.0" }`.
Al publicar, esas dependencias se validan y quedan ligadas a la integridad del
paquete; al instalar se resuelve recursivamente el árbol, se rechazan ciclos y
conflictos de versiones y se escriben todos los paquetes en `.isma/paquetes`.
`isma.lock` conserva versión, registro e integridad de cada paquete, y una
instalación posterior sin `@versión` reutiliza la versión fijada; para cambiarla
hay que solicitar una versión explícita. Solo se admiten versiones exactas y una
versión por nombre dentro del árbol. Para CI, `isma instalar paquete
--frozen-lockfile` exige que manifiesto, versiones e integridades del árbol ya
coincidan con `isma.lock`; reinstala sin modificar manifiesto ni lock. Esta
opción solo se admite para paquetes remotos. `isma desinstalar paquete` retira
una dependencia directa y elimina sus transitivas solo cuando ya no las requiere
otra dependencia del proyecto. La instalación y retirada usan staging,
rollback y serialización por proyecto dentro del proceso; no hay bloqueo entre
procesos ni recuperación garantizada tras una caída abrupta.

Las tareas incluidas por un paquete viven en su namespace: por ejemplo,
`Haz matematicas.doble con 5` o `el resultado de matematicas.doble con 5`.
Dentro del paquete, las llamadas no cualificadas a sus propias tareas se
resuelven automáticamente en ese namespace; las tareas de dependencias se
llaman como `dependencia.tarea`. No se añaden nombres de tareas de paquetes al
espacio global, de modo que paquetes distintos y el programa pueden definir la
misma tarea sin colisionar.

El registro integrado protege los nombres oficiales y conserva las versiones comunitarias publicadas
sin permitir sobrescribirlas; la versión predeterminada es la mayor versión
semántica. Las cuotas incluyen el historial. El registro es en memoria y aún no
autentica autores: otra persona podría publicar una versión nueva de un paquete
comunitario. `juegos-base` 1.0.1 conserva disponible la versión 1.0.0.

Studio ejecuta las solicitudes de `/api/run` y valida las publicaciones del
registro en workers separados, con hasta cuatro trabajos concurrentes y un plazo
máximo. La solicitud JSON admite hasta 256.000 bytes. El JSON del resultado
producido en el worker se limita a 384.000 bytes y el cuerpo HTTP final de
`/api/run` a 1.000.000 bytes. Si hace falta, se recortan campos opcionales y la
respuesta lo indica; esos topes no sustituyen los límites de ejecución. Esto
evita bloquear el hilo HTTP durante esas tareas, pero no constituye una frontera
de seguridad de procesos. En vista previa
no se puede ejecutar código por HTTP ni publicar en el registro. En Studio, el
iframe de juego conserva el sandbox sin `allow-same-origin` y la API multijugador
local predeterminada se canaliza mediante un relay limitado al iframe activo y
protegido con CSRF. La API devuelve un `playerToken` individual para impedir que
otro cliente sobrescriba el estado de un jugador existente, pero no autentica
usuarios ni restringe quién puede unirse a una sala pública; no la expongas a
redes no confiables.

## Pruebas y web

```bash
npm test
npm run dev
```

Más ejemplos en `examples/` y referencia de sintaxis en `docs/lenguaje.md`.

### Acceso a archivos del proyecto

La opción `--permitir-archivos` habilita la lectura y escritura dentro del proyecto, no el acceso ilimitado al sistema. Por defecto se rechazan los componentes `.env*`, `.git`, `.npmrc` y `.isma`, también al llegar a ellos mediante otra ruta. Si realmente necesitas acceder a esos datos, `isma ejecutar` y `isma consola` aceptan el opt-in explícito `--permitir-archivos-sensibles`; implica `--permitir-archivos` y permite leerlos o sobrescribirlos dentro del proyecto, así que úsalo solo con código de confianza. Las rutas con caracteres de control, enlaces duros y escapes del proyecto siguen rechazados; los enlaces simbólicos no pueden salir del proyecto. Estas comprobaciones no ofrecen aislamiento frente a otro proceso local capaz de modificar las rutas simultáneamente.

### Campos y números aleatorios

Al consultar un campo se prefiere una coincidencia exacta; si no existe, se busca ignorando mayúsculas y tildes y se rechazan las coincidencias ambiguas. En cambio, la igualdad estructural de objetos exige nombres de campo exactos. Los números aleatorios son enteros: un intervalo sin ningún entero seguro se rechaza con un error.

### Esquemas y tablas

Los rangos de un esquema son inclusivos. Las restricciones no reconocidas se
rechazan, en lugar de ignorarse:

```text
Esquema persona:
  edad es número está entre 0 y 120
Fin
```

Para insertar en una tabla cuyo nombre tiene varias palabras, usa un separador
explícito (`Inserta en la tabla mis usuarios el valor fila`) o entrecomilla el
nombre (`Inserta en la tabla "mis usuarios" fila`).

### Salas multijugador

Los nombres de sala admiten letras (también con tildes), números, espacios, guiones
y guiones bajos; se normalizan a Unicode NFC y minúsculas. Los identificadores de
jugador solo admiten letras ASCII, números, guiones y guiones bajos. Se rechazan
identificadores no válidos en vez de transformarlos silenciosamente.

### Consola interactiva

`isma consola` conserva variables, constantes, tareas, garantías, tablas,
esquemas, eventos y componentes entre entradas. Para escribir un bloque, termina
cada línea y ciérralo con `Fin`; mientras esté abierto aparece el indicador
`...>`. Escribe `cancelar` para descartar un bloque incompleto. La consola usa el
intérprete. Si una entrada falla, se descartan sus cambios de estado interno;
la salida ya impresa y las escrituras de archivos realizadas con
`--permitir-archivos` no se pueden deshacer. Los bloques `Prueba` aíslan el
estado interno, pero tampoco revierten la salida ni las escrituras de archivos.

En la semántica actual, las asignaciones de una tarea llamada desde el nivel
principal quedan visibles al terminar; las asignaciones de una llamada anidada
se restauran al volver a su llamante. Los parámetros se restauran al salir.

### Filtros y variables exteriores

En una tubería puedes usar un alias explícito para evitar que los campos de cada
objeto oculten variables exteriores. Por ejemplo:

```text
Toma personas -> filtra cada p donde p.edad > edad -> guarda como mayores
```

Aquí `p.edad` es el campo de la persona y `edad` es la variable exterior. La
sintaxis anterior `filtra donde edad > 18` sigue funcionando y mantiene su
comportamiento histórico: los campos se exponen por nombre durante el filtro.

### Temporizadores y condiciones

Por ahora `Cada ... segundos` y `Después de ... segundos` son simulaciones
síncronas: ejecutan sus instrucciones inmediatamente, sin esperar tiempo real.
En condiciones, `falso`, `nulo`, `0`, el texto vacío y la lista vacía se
consideran falsos; un objeto vacío y un texto de espacios son verdaderos,
aunque la condición `está vacío` también los considera vacíos. Las comparaciones
de texto del lenguaje ignoran mayúsculas y tildes; para buscar respetándolas usa
`contiene exactamente` o `no contiene exactamente`, también con listas. La traza
sí muestra cambios exactos. Las tareas usadas en garantías deben ser puras: durante la comprobación
de garantías se rechazan sus escrituras en memoria. La reversión de memoria no
deshace la salida ya impresa ni efectos externos como escrituras de archivos.

En listas y argumentos, la coma separa elementos; para evitar la ambigüedad con
los decimales, usa punto en números dentro de colecciones (`3.14, 2.5`). En
listas entre corchetes puedes usar punto y coma como separador explícito para
escribir decimales con coma (`[3,14; 2,5]`); `[1,2,3]` sigue siendo una lista
de tres enteros. Los
textos con comas o conjunciones deben ir entre comillas. También se pueden usar
corchetes para listas anidadas, por ejemplo `[1 más 2, [4, 5], "a,b"]`.
Fuera de un proyecto se pueden usar directamente los paquetes oficiales incluidos.
Si una variable se llama
como un literal (`si`, `no`, `cierto`, `nada`, `verdadero`, `falso` o `nulo`),
usa `el valor de si`, por ejemplo, para leerla sin ambigüedad. En la consola se pueden
redefinir tareas con el mismo número de argumentos, pero no cambiar su aridad.

Los nombres de proyecto se pasan a minúsculas y los espacios se sustituyen por
guiones; solo se admiten letras ASCII sin tildes, números y guiones, incluidos
guiones repetidos o finales. Por ejemplo, `cálculo` y `españa` deben escribirse
como `calculo` y `espana`. Los nombres reservados de Windows se rechazan. Al escribir archivos, la carpeta padre debe existir; IsmaCode
no la crea automáticamente y mantiene las comprobaciones de rutas del proyecto.

## Licencia

IsmaCode se distribuye bajo la licencia **MIT**, con aviso de copyright a nombre
de IsmaRagnar. Al redistribuir copias o partes sustanciales del software, hay
que conservar el aviso de autoría y el texto de la licencia. La MIT no exige
mostrar un crédito en cada aplicación creada con IsmaCode; solo al redistribuir
el propio IsmaCode (o partes sustanciales de su código).
