# Apuntes de sintaxis (IsmaCode 1.0.0)

Notas rápidas con las frases que entiende el intérprete. Los archivos van con extensión `.ic` y si hay un error de sintaxis para antes de ejecutar nada.

## Comentarios

Sirven `#`, `//`, `Nota:` o `Comentario:`:

```text
# comentario
// otro comentario
Nota: esto no se ejecuta
```

## Mostrar texto

`Dime`, `Muestra`, `Enséñame`, `Imprime`, `Escribe` (cualquiera vale):

```text
Dime Hola {mi nombre}, tienes {puntos} puntos
```

## Variables y constantes

```text
Me llamo Ismael
Tengo 20 años
puntos es 10
constante maximo es 100
```

Las comparaciones de texto ignoran tildes y mayúsculas (menos la `ñ`). Si una
variable se llama como un literal (`si`, `no`, `cierto`, `nada`, `verdadero`,
`falso` o `nulo`), usa `el valor de` para distinguir la variable del literal:

```text
Guarda si como 1
Dime el valor de si
```

## Operaciones

```text
total es precio más envio
Sube puntos en 5
Baja vidas en 1
Duplica puntos
```

También entiende `más`, `menos`, `por`, `entre`, `un número al azar entre 1 y 6`, `en mayúsculas`, `en minúsculas` y `redondea`. Los cálculos encadenados respetan la precedencia habitual (`por`/`entre` antes de `más`/`menos`) y los paréntesis agrupan operaciones; el acceso a campos admite rutas anidadas como `perfil.direccion.ciudad`, también en la interpolación de `Dime`: `Dime "{perfil.direccion.ciudad}"`.

`Longitud de` cuenta grafemas en textos, elementos en listas y campos en objetos. Para los demás valores cuenta los caracteres de su representación visible: `verdadero` mide 9, `falso` 5 y `nulo` 4.

## Condiciones y bucles

```text
Si puntos es mayor que 10:
  Dime "Vas bien"
De lo contrario:
  Dime "Sigue intentando"
Fin

Según nota:
  si es de 90 a 100 -> Dime "Sobresaliente"
  en otro caso -> Dime "Aprobado"
Fin

Repite 3 veces:
  Dime "hola"
Fin

Para cada item en lista:
  Dime item
Fin
```

También hay `Mientras ...:` y rangos (`Para i desde 1 hasta 5:`).

## Listas, objetos y tareas

```text
frutas es una lista con manzana, pera
Añade uva a frutas
numeros es [3, 5]
Actualiza el elemento 2 de numeros a 8
perfil es un objeto con nombre: Ismael y puntos: 100
clave es "color"
detalles es un objeto con [clave]: "azul"
primera es [1, 2]
segunda es [3, 4]
todas es primera más segunda

Para sumar con a y b:
  Devuelve a más b
Fin
```

`Actualiza el elemento` reemplaza una posición de una lista (la primera posición
es `1`); falla si la variable no contiene una lista o la posición es inválida.

`más` suma dos números o concatena dos listas, respetando el límite agregado
de elementos. En objetos, `[expresión]: valor` calcula una clave dinámica; debe
evaluarse a texto y, como los campos escritos directamente, se normaliza y no
puede repetir una clave existente.

Las llamadas a tareas también pueden aparecer dentro de los argumentos de otra
tarea y como elementos de listas:

```text
Para doble con n:
  Devuelve n por 2
Fin
Para sumar con a y b:
  Devuelve a más b
Fin
Guarda total como el resultado de sumar con el resultado de doble con 2 y 3
```

## Web, gráficos y juegos 2D

Puedes armar páginas reactivas (`Crea una página web llamada "..."`), gráficos (`Crea un gráfico ...`) o juegos en Canvas (`Crea un juego llamado "..."`) y verlos con `isma abrir archivo.ic` o compilarlos con `isma compilar archivo.ic`. Las plantillas de texto de páginas y componentes web también admiten rutas anidadas, por ejemplo `Inicial: {perfil.direccion.ciudad}` o `Inicial: {el campo ciudad de perfil.direccion}`; se resuelven al crear o añadir el elemento.

## Paquetes y pruebas

- `Usa el paquete matematicas` carga un paquete local o del registro. Sus tareas se llaman con el namespace del paquete, por ejemplo `Haz matematicas.doble con 5` o `el resultado de matematicas.doble con 5`. Las llamadas internas a tareas del mismo paquete se cualifican al cargarlo; para una dependencia se usa `dependencia.tarea`. Así pueden coexistir tareas con el mismo nombre en paquetes distintos o en el programa principal.
- `Prueba "caso": ... Verifica que ... Fin` corre tests dentro del mismo `.ic`.
- `Intenta: ... Si falla: ... Fin` captura errores en ejecución.
