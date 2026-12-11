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

Las comparaciones de texto ignoran tildes y mayúsculas (menos la `ñ`).

## Operaciones

```text
total es precio más envio
Sube puntos en 5
Baja vidas en 1
Duplica puntos
```

También entiende `más`, `menos`, `por`, `entre`, `un número al azar entre 1 y 6`, `en mayúsculas`, `en minúsculas` y `redondea`.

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
perfil es un objeto con nombre: Ismael y puntos: 100

Para sumar con a y b:
  Devuelve a más b
Fin
```

## Web, gráficos y juegos 2D

Puedes armar páginas reactivas (`Crea una página web llamada "..."`), gráficos (`Crea un gráfico ...`) o juegos en Canvas (`Crea un juego llamado "..."`) y verlos con `isma abrir archivo.ic` o compilarlos con `isma compilar archivo.ic`.

## Paquetes y pruebas

- `Usa el paquete matematicas` carga módulos locales o del registro.
- `Prueba "caso": ... Verifica que ... Fin` corre tests dentro del mismo `.ic`.
- `Intenta: ... Si falla: ... Fin` captura errores en ejecución.
