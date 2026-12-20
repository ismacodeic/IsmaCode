#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PREFIX_DIR="${PREFIX:-/data/data/com.termux/files/usr}"
if [[ ! "${PREFIX_DIR}" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo "Error: PREFIX no es una ruta segura para el shebang." >&2
  exit 1
fi
BIN_DIR="${PREFIX_DIR}/bin"
ISMA_BIN="${BIN_DIR}/isma"
CLI_ENTRY="${ROOT_DIR}/dist/src/cli.js"

echo "IsmaCode 1.0.0 - Instalador para Termux"

if ! command -v node >/dev/null 2>&1; then
  if command -v pkg >/dev/null 2>&1; then
    echo "Node.js no encontrado. Instalando nodejs-lts en Termux..."
    pkg update -y && pkg install -y nodejs-lts
  else
    echo "Error: se requiere Node.js 20 o superior." >&2
    exit 1
  fi
fi

NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
if [ "${NODE_MAJOR}" -lt 20 ]; then
  echo "Error: se requiere Node.js 20 o superior (detectado: $(node -v))." >&2
  echo "Actualiza en Termux con: pkg update && pkg install -y nodejs-lts" >&2
  exit 1
fi

NEEDS_BUILD=0
if [ ! -f "${CLI_ENTRY}" ] || [ "${1:-}" = "--recompilar" ]; then
  NEEDS_BUILD=1
elif [ -n "$(find "${ROOT_DIR}/src" -type f -newer "${CLI_ENTRY}" 2>/dev/null | head -n 1)" ]; then
  NEEDS_BUILD=1
fi

if [ "${NEEDS_BUILD}" -eq 1 ]; then
  echo "Compilando el motor de IsmaCode..."
  if [ -x "${ROOT_DIR}/node_modules/.bin/tsc" ]; then
    (cd "${ROOT_DIR}" && "${ROOT_DIR}/node_modules/.bin/tsc" -p tsconfig.isma.json)
  else
    echo "Instalando TypeScript localmente para compilar IsmaCode..."
    (cd "${ROOT_DIR}" && npm install --no-save --no-audit --no-fund typescript @types/node && npx tsc -p tsconfig.isma.json)
  fi
fi

if command -v termux-fix-shebang >/dev/null 2>&1 && [ -f "${CLI_ENTRY}" ]; then
  termux-fix-shebang "${CLI_ENTRY}" || true
fi

mkdir -p "${BIN_DIR}"
# las comillas posix evitan que los caracteres de la ruta se ejecuten como shell.
QUOTED_CLI="${CLI_ENTRY//\'/\'\\\'\'}"
printf '#!%s/bin/sh\nexec node '\''%s'\'' "$@"\n' "${PREFIX_DIR}" "${QUOTED_CLI}" > "${ISMA_BIN}"
chmod +x "${ISMA_BIN}"

echo ""
echo "IsmaCode instalado correctamente en ${ISMA_BIN}"
"${ISMA_BIN}" version
echo ""
echo "Prueba ahora:"
echo "  isma entorno"
echo "  isma ejecutar ${ROOT_DIR}/examples/natural.ic"
echo "  isma consola"
echo "  isma estudio"
