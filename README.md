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

Necesitas Node 20+ y pnpm:

```bash
pnpm install
pnpm build:isma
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
- `isma estudio`: abre el editor local con depurador
- `isma compilar archivo.ic`: saca un paquete listo para PC o Termux
- `isma consola`: modo interactivo
- `isma nuevo mi-proyecto`: crea carpeta base con `isma.json`

## Pruebas y web

```bash
pnpm test
pnpm dev
```

Más ejemplos en `examples/` y referencia de sintaxis en `docs/lenguaje.md`.
