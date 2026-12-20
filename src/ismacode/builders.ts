import { IsmaError } from './errors.js'
import { isCommentLine, normalizeMemoryName, normalizeText } from './text.js'
import type {
  GameArtifact,
  GameEntitySpec,
  GameRuleSpec,
  GameShape,
  WebElementSpec,
} from './types.js'

// nombres de colores en español para no estar copiando hex a mano en cada juego.
const COLOR_MAP: Readonly<Record<string, string>> = {
  rojo: '#ef4444',
  roja: '#ef4444',
  azul: '#3b82f6',
  verde: '#22c55e',
  esmeralda: '#10b981',
  amarillo: '#eab308',
  amarilla: '#eab308',
  dorado: '#f59e0b',
  dorada: '#f59e0b',
  oro: '#f59e0b',
  naranja: '#f97316',
  morado: '#8b5cf6',
  morada: '#8b5cf6',
  violeta: '#8b5cf6',
  rosa: '#ec4899',
  cyan: '#06b6d4',
  cian: '#06b6d4',
  turquesa: '#14b8a6',
  coral: '#fb7185',
  blanco: '#f8fafc',
  blanca: '#f8fafc',
  negro: '#0f172a',
  negra: '#0f172a',
  gris: '#94a3b8',
}

const VALID_SHAPES: ReadonlySet<GameShape> = new Set([
  'nave',
  'estrella',
  'roca',
  'moneda',
  'circulo',
  'cuadrado',
  'corazon',
  'fantasma',
])

export function resolveSpanishColor(
  raw: string | undefined,
  fallback: string,
): string {
  if (!raw) return fallback
  const t = raw.trim().replace(/^["“”]|["“”]$/g, '')
  if (/^#[0-9a-f]{3,8}$/i.test(t)) return t
  const key = normalizeText(t)
  return COLOR_MAP[key] ?? fallback
}
function unquote(value: string): string {
  return value
    .trim()
    .replace(/^(?:"|“|”|'|")|(?:"|“|”|'|")$/g, '')
    .trim()
}
function maskQuotedForSearch(value: string): string {
  const chars = value.split('')
  let closing = ''
  let escaped = false
  for (let index = 0; index < value.length; index++) {
    const character = value[index]
    if (closing) {
      chars[index] = ' '
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === closing) closing = ''
    } else if (character === '"' || character === "'") {
      closing = character
      chars[index] = ' '
    } else if (character === '“') {
      closing = '”'
      chars[index] = ' '
    } else if (character === '”') {
      chars[index] = ' '
    }
  }
  return chars.join('')
}
function splitGameRuleActions(value: string): string[] {
  const masked = maskQuotedForSearch(value)
  const separators = /\s+y\s+(?=(?:suma|gana|da|añade|anade|resta|quita|pierde|diga|di|muestra|muestre)\b)/gi
  const actions: string[] = []
  let start = 0
  for (const match of masked.matchAll(separators)) {
    const index = match.index ?? 0
    actions.push(value.slice(start, index).trim())
    start = index + match[0].length
  }
  actions.push(value.slice(start).trim())
  return actions.filter(Boolean)
}
function splitQuotedOrNaturalList(value: string): string[] {
  // guardamos las posiciones originales; las comas y conjunciones entre comillas
  // siguen siendo texto y no separadores.
  const parts: string[] = []
  let start = 0
  let closing = ''
  let escaped = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (closing) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === closing) closing = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '“') { closing = ch === '“' ? '”' : ch; continue }
    if (ch === ',') {
      parts.push(value.slice(start, i))
      start = i + 1
      continue
    }
    const conjunction = value.slice(i).match(/^\s+(?:y|e)\s+/i)
    if (conjunction) {
      parts.push(value.slice(start, i))
      i += conjunction[0].length - 1
      start = i + 1
    }
  }
  if (closing) throw new IsmaError('La lista contiene una comilla sin cerrar.')
  parts.push(value.slice(start))
  return parts.map(unquote).filter(Boolean)
}

export function parseWebHeader(
  source: string,
  line: number,
): { title: string; theme: 'claro' | 'oscuro'; accent: string } | null {
  const trimmed = source.trim().replace(/:$/, '')
  const match = trimmed.match(
    /^(?:crea|haz|diseña|construye|abre)\s+(?:una\s+)?(?:p[aá]gina\s+web|web|sitio(?:\s+web)?)(?:\s+(?:llamad[ao]|titulad[ao]|con\s+t[ií]tulo)\s+("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|“[^”]*”|.+?))?(?:\s+con\s+(?:tema|estilo)\s+(claro|oscuro))?(?:\s+(?:y\s+)?(?:color|acento)\s+([^\s,]+))?$/i,
  )
  if (!match) return null
  let rawTitle = match[1] ? unquote(match[1]) : 'Mi página en IsmaCode'
  let theme: 'claro' | 'oscuro' =
    match[2] && normalizeText(match[2]) === 'oscuro' ? 'oscuro' : 'claro'
  let accent = resolveSpanishColor(match[3], '#e11d48')

  const titleWasQuoted = !!match[1] && /^(?:"[\s\S]*"|'[\s\S]*'|“[\s\S]*”)$/.test(match[1].trim())
  const inlineTheme = titleWasQuoted ? null : rawTitle.match(
    /^(.+?)\s+con\s+(?:tema|estilo)\s+(claro|oscuro)(?:\s+(?:y\s+)?(?:color|acento)\s+([^\s,]+))?$/i,
  )
  if (inlineTheme) {
    rawTitle = unquote(inlineTheme[1])
    theme = normalizeText(inlineTheme[2]) === 'oscuro' ? 'oscuro' : 'claro'
    if (inlineTheme[3]) accent = resolveSpanishColor(inlineTheme[3], accent)
  }

  if (!rawTitle)
    throw new IsmaError('Falta el título de la página web.', { line })
  return { title: rawTitle, theme, accent }
}

export function parseWebElementLine(
  source: string,
  line: number,
): WebElementSpec | null {
  const original = source.trim()
  const explicitPageTarget = original.match(
    /^(?:añade|agrega|pon|muestra|incluye|coloca|crea)\s+a\s+la\s+p[aá]gina\s+web\s+(.+)$/i,
  )
  const trimmed = explicitPageTarget ? `Pon ${explicitPageTarget[1]}` : original

  const useCompMatch = trimmed.match(
    /^(?:usa|inserta|incluye|pon)\s+(?:el\s+)?componente\s+([^\s]+)(?:\s+con\s+(.+))?$/i,
  )
  if (useCompMatch) {
    const name = normalizeMemoryName(useCompMatch[1])
    const args = useCompMatch[2]
      ? splitQuotedOrNaturalList(useCompMatch[2])
      : []
    return { kind: 'component-use', name, arguments: args }
  }

  const verbPrefix = /^(?:pon|añade|agrega|muestra|incluye|coloca|crea)\s+/i
  if (!verbPrefix.test(trimmed)) return null
  const rest = trimmed.replace(verbPrefix, '').trim()

  let heroMatch = rest.match(
    /^(?:un\s+)?(?:encabezado|portada|hero|cabecera)\s+(.+?)(?:\s+con\s+subt[ií]tulo\s+(.+))?$/i,
  )
  if (heroMatch) {
    return {
      kind: 'hero',
      title: unquote(heroMatch[1]),
      ...(heroMatch[2] ? { subtitle: unquote(heroMatch[2]) } : {}),
    }
  }

  const headingMatch = rest.match(
    /^(?:un\s+)?(?:t[ií]tulo|subt[ií]tulo|secci[oó]n)\s+(.+)$/i,
  )
  if (headingMatch) {
    return { kind: 'heading', text: unquote(headingMatch[1]) }
  }

  const textMatch = rest.match(
    /^(?:un\s+)?(?:texto|p[aá]rrafo|descripci[oó]n|mensaje)\s+(.+)$/i,
  )
  if (textMatch) {
    return { kind: 'text', text: unquote(textMatch[1]) }
  }

  const cardMatch = rest.match(
    /^(?:una\s+)?tarjeta\s+(.+?)\s+con\s+(?:texto|descripci[oó]n)\s+(.+?)(?:\s+y\s+etiqueta\s+(.+))?$/i,
  )
  if (cardMatch) {
    return {
      kind: 'card',
      title: unquote(cardMatch[1]),
      text: unquote(cardMatch[2]),
      ...(cardMatch[3] ? { badge: unquote(cardMatch[3]) } : {}),
    }
  }

  const statMatch = rest.match(
    /^(?:un\s+dato|una\s+m[eé]trica|un\s+indicador)\s+(.+?)\s+con\s+(?:valor\s+)?(.+)$/i,
  )
  if (statMatch) {
    return {
      kind: 'stat',
      label: unquote(statMatch[1]),
      value: unquote(statMatch[2]),
    }
  }

  const listMatch = rest.match(/^(?:una\s+)?lista\s+con\s+(.+)$/i)
  if (listMatch) {
    const items = splitQuotedOrNaturalList(listMatch[1])
    if (items.length === 0)
      throw new IsmaError('La lista de la web está vacía.', { line })
    return { kind: 'list', items }
  }

  const inputMatch = rest.match(
    /^(?:una\s+entrada|un\s+campo(?:\s+de\s+texto)?)\s+(.+?)(?:\s+con\s+(?:pista|placeholder|ejemplo)\s+(.+))?$/i,
  )
  if (inputMatch) {
    const label = unquote(inputMatch[1])
    return {
      kind: 'input',
      name: normalizeMemoryName(label),
      label,
      ...(inputMatch[2] ? { placeholder: unquote(inputMatch[2]) } : {}),
    }
  }

  const reactiveButtonMatch = rest.match(
    /^(?:un\s+)?bot[oó]n\s+(.+?)\s+que\s+(?:al\s+pulsar\s+|al\s+hacer\s+clic\s+)?(suba|aumente|sume|baje|reste|reduzca|cambie|ponga)\s+(.+?)\s+(?:en|a)\s+(.+)$/i,
  )
  if (reactiveButtonMatch) {
    let label = unquote(reactiveButtonMatch[1])
    const verb = normalizeText(reactiveButtonMatch[2])
    const target = normalizeMemoryName(reactiveButtonMatch[3])
    let rawVal = unquote(reactiveButtonMatch[4])
    const mode: 'add' | 'sub' | 'set' =
      verb === 'baje' || verb === 'reste' || verb === 'reduzca'
        ? 'sub'
        : verb === 'cambie' || verb === 'ponga'
          ? 'set'
          : 'add'
    const parsedVal: string | number | boolean = /^-?\d+(?:[.,]\d+)?$/.test(
      rawVal,
    )
      ? Number(rawVal.replace(',', '.'))
      : normalizeText(rawVal) === 'verdadero'
        ? true
        : normalizeText(rawVal) === 'falso'
          ? false
          : rawVal
    return {
      kind: 'button',
      label,
      action: { kind: 'mutate', target, mode, value: parsedVal },
    }
  }

  const buttonMatch = rest.match(
    /^(?:un\s+)?bot[oó]n\s+(.+?)\s+que\s+(?:al\s+pulsar\s+|al\s+hacer\s+clic\s+)?(?:(diga|muestre|responda)\s+(.+)|(cuente\s+clics|sume\s+clics))$/i,
  )
  if (buttonMatch) {
    const label = unquote(buttonMatch[1])
    if (buttonMatch[4]) {
      return { kind: 'button', label, action: { kind: 'counter', label } }
    }
    return {
      kind: 'button',
      label,
      action: { kind: 'message', text: unquote(buttonMatch[3]) },
    }
  }

  const simpleButton = rest.match(/^(?:un\s+)?bot[oó]n\s+(.+)$/i)
  if (simpleButton) {
    const label = unquote(simpleButton[1])
    return {
      kind: 'button',
      label,
      action: { kind: 'message', text: `Has pulsado '${label}'.` },
    }
  }

  return null
}

function parseShape(raw: string | undefined, fallback: GameShape): GameShape {
  if (!raw) return fallback
  const normalized = normalizeText(unquote(raw))
  if (normalized === 'corazon' || normalized === 'corazón') return 'corazon'
  if (
    normalized === 'circulo' ||
    normalized === 'círculo' ||
    normalized === 'pelota' ||
    normalized === 'bola'
  )
    return 'circulo'
  if (
    normalized === 'cuadrado' ||
    normalized === 'caja' ||
    normalized === 'bloque'
  )
    return 'cuadrado'
  if (
    normalized === 'meteorito' ||
    normalized === 'asteroide' ||
    normalized === 'piedra'
  )
    return 'roca'
  if (normalized === 'enemigo' || normalized === 'fantasma') return 'fantasma'
  if (VALID_SHAPES.has(normalized as GameShape)) return normalized as GameShape
  return fallback
}

function parseBackground(raw: string | undefined): GameArtifact['background'] {
  if (!raw) return 'noche'
  let key = normalizeText(unquote(raw))
  if (key === 'cielo' || key === 'dia') return 'cielo'
  if (key === 'espacio' || key === 'galaxia') return 'espacio'
  if (key === 'bosque' || key === 'selva' || key === 'verde') return 'bosque'
  if (key === 'oscuro' || key === 'negro') return 'oscuro'
  if (key === 'claro' || key === 'blanco') return 'claro'
  return 'noche'
}

export function parseGameHeader(
  source: string,
): {
  title: string
  width: number
  height: number
  background: GameArtifact['background']
} | null {
  let trimmed = source.trim().replace(/:$/, '')
  const match = trimmed.match(
    /^(?:crea|haz|diseña|construye)\s+(?:un\s+)?(?:videojuego|juego)(?:\s+(?:llamado|titulado)\s+(.+?))?(?:\s+de\s+(\d+)\s*(?:por|x)\s*(\d+))?(?:\s+con\s+fondo\s+([^\s,]+))?$/i,
  )
  if (!match) return null

  let title = match[1] ? unquote(match[1]) : 'Mi juego en IsmaCode'
  let width = match[2] ? Number(match[2]) : 600
  let height = match[3] ? Number(match[3]) : 360
  let background = parseBackground(match[4])

  let sizeInTitle = title.match(
    /^(.+?)\s+de\s+(\d+)\s*(?:por|x)\s*(\d+)(?:\s+con\s+fondo\s+([^\s,]+))?$/i,
  )
  if (sizeInTitle) {
    title = unquote(sizeInTitle[1])
    width = Number(sizeInTitle[2])
    height = Number(sizeInTitle[3])
    if (sizeInTitle[4]) background = parseBackground(sizeInTitle[4])
  } else {
    const bgInTitle = title.match(/^(.+?)\s+con\s+fondo\s+([^\s,]+)$/i)
    if (bgInTitle) {
      title = unquote(bgInTitle[1])
      background = parseBackground(bgInTitle[2])
    }
  }

  width = Math.min(900, Math.max(320, Math.round(width)))
  height = Math.min(600, Math.max(240, Math.round(height)))

  return { title: title || 'Mi juego en IsmaCode', width, height, background }
}

const PLAYER_CLAUSE_STARTS = new Set([
  'en', 'con', 'color', 'forma', 'velocidad', 'tamano', 'tamaño',
])
const ENTITY_CLAUSE_STARTS = new Set([
  'al', 'azar', 'que', 'con', 'de', 'en', 'color', 'forma', 'velocidad',
  'tamano', 'tamaño', 'cantidad', 'persigue', 'persiguen', 'persiga', 'persigan',
  'sigue', 'sigan', 'rebota', 'rebotan', 'aparece', 'aparecen', 'aparezca',
  'aparezcan', 'aleatorio',
])

function parseGameName(
  source: string,
  clauseStarts: ReadonlySet<string>,
): string | undefined {
  let remainder = source.trimStart()
  let explicitName = false
  const label = remainder.match(/^llamad[oa]s?\s+/i)
  if (label) {
    explicitName = true
    remainder = remainder.slice(label[0].length)
  }

  const quoted = remainder.match(/^(?:"([^"]+)"|'([^']+)'|“([^”]+)”)(?:\s+|$)/)
  if (quoted) return quoted[1] ?? quoted[2] ?? quoted[3]

  const token = remainder.match(/^([^\s,]+)/)?.[1]
  if (!token || (!explicitName && clauseStarts.has(normalizeText(token))))
    return undefined
  return token
}

export function parseGameBlock(
  header: {
    title: string
    width: number
    height: number
    background: GameArtifact['background']
  },
  bodyLines: Array<{ source: string; number: number }>,
  _headerLine: number,
): GameArtifact {
  const game: GameArtifact = {
    kind: 'game',
    title: header.title,
    width: header.width,
    height: header.height,
    background: header.background,
    player: {
      name: 'Jugador',
      x: Math.round(header.width / 2),
      y: Math.round(header.height - 54),
      shape: 'nave',
      color: '#06b6d4',
      speed: 6,
      size: 22,
    },
    controls: 'flechas',
    entities: [],
    rules: [],
    lives: 3,
    winScore: 100,
  }

  for (const entry of bodyLines) {
    const line = entry.source.trim()
    let normalized = normalizeText(line)
    if (!normalized || isCommentLine(line)) {
      continue
    }

    const playerMatch = line.match(
      /^(?:pon|coloca|crea|añade)\s+(?:(?:al|un)\s+)?jugador\b(.*)$/i,
    )
    if (playerMatch) {
      const playerName = parseGameName(playerMatch[1], PLAYER_CLAUSE_STARTS)
      if (playerName) game.player.name = playerName
      const searchableLine = maskQuotedForSearch(line)
      const posMatch = searchableLine.match(/\ben\s+(\d+)\s*,\s*(\d+)/i)
      if (posMatch) {
        game.player.x = Math.min(
          game.width - 20,
          Math.max(20, Number(posMatch[1])),
        )
        game.player.y = Math.min(
          game.height - 20,
          Math.max(20, Number(posMatch[2])),
        )
      }
      let shapeMatch = searchableLine.match(/forma\s+([^\s,]+)/i)
      if (shapeMatch)
        game.player.shape = parseShape(shapeMatch[1], game.player.shape)
      const colorMatch = searchableLine.match(/color\s+([^\s,]+)/i)
      if (colorMatch)
        game.player.color = resolveSpanishColor(
          colorMatch[1],
          game.player.color,
        )
      const speedMatch = searchableLine.match(/velocidad\s+(\d+(?:[.,]\d+)?)/i)
      if (speedMatch)
        game.player.speed = Math.min(
          18,
          Math.max(1, Number(speedMatch[1].replace(',', '.'))),
        )
      let sizeMatch = searchableLine.match(/tama[ñn]o\s+(\d+)/i)
      if (sizeMatch)
        game.player.size = Math.min(48, Math.max(10, Number(sizeMatch[1])))
      continue
    }

    const entityMatch = line.match(
      /^(?:pon|coloca|crea|añade|agrega)\s+(?:(\d+)\s+)?(?:un\s+|una\s+|unos\s+|unas\s+)?(objetivos?|premios?|monedas?|estrellas?|obst[aá]culos?|enemigos?|peligros?)\b(.*)$/i,
    )
    if (entityMatch) {
      const count = entityMatch[1]
        ? Math.min(12, Math.max(1, Number(entityMatch[1])))
        : 2
      const kindWord = normalizeText(entityMatch[2])
      const isObstacle =
        kindWord.startsWith('obstaculo') ||
        kindWord.startsWith('enemigo') ||
        kindWord.startsWith('peligro')
      const rawName = parseGameName(entityMatch[3], ENTITY_CLAUSE_STARTS)
      const name = rawName ?? (isObstacle ? 'Meteorito' : 'Estrella')
      const searchableTail = maskQuotedForSearch(line)
      const normTail = normalizeText(searchableTail)

      let behavior: GameEntitySpec['behavior'] = 'fall'
      if (/aparezc[ae]n?\s+al\s+azar|al\s+azar|aleatorio/.test(normTail))
        behavior = 'random'
      else if (/rebot[ae]n?/.test(normTail)) behavior = 'bounce'
      else if (/(?:persigu(?:e|en)|persiga(?:n)?|siga(?:n)?)\s+al\s+jugador/.test(normTail))
        behavior = 'chase'

      const shapeMatch = searchableTail.match(/forma\s+([^\s,]+)/i)
      const colorMatch = searchableTail.match(/color\s+([^\s,]+)/i)
      let speedMatch = searchableTail.match(/velocidad\s+(\d+(?:[.,]\d+)?)/i)
      let sizeMatch = searchableTail.match(/tama[ñn]o\s+(\d+)/i)
      const countMatch = searchableTail.match(/cantidad\s+(\d+)/i)

      const entity: GameEntitySpec = {
        name,
        role: isObstacle ? 'obstacle' : 'target',
        shape: parseShape(shapeMatch?.[1], isObstacle ? 'roca' : 'estrella'),
        color: resolveSpanishColor(
          colorMatch?.[1],
          isObstacle ? '#ef4444' : '#f59e0b',
        ),
        speed: speedMatch
          ? Math.min(14, Math.max(1, Number(speedMatch[1].replace(',', '.'))))
          : isObstacle
            ? 3.5
            : 2.8,
        behavior,
        size: sizeMatch ? Math.min(44, Math.max(10, Number(sizeMatch[1]))) : 18,
        count: countMatch
          ? Math.min(12, Math.max(1, Number(countMatch[1])))
          : count,
      }
      game.entities.push(entity)
      continue
    }

    if (/^(?:controla|mueve|usa)\b/i.test(line)) {
      if (/raton|mouse/.test(normalized)) game.controls = 'raton'
      else if (/wasd/.test(normalized)) game.controls = 'wasd'
      else if (
        /4\s*direcciones|cuatro\s*direcciones|todas\s*direcciones|libremente/.test(
          normalized,
        )
      ) {
        game.controls = 'flechas-4'
      } else {
        game.controls = 'flechas'
      }
      continue
    }

    let ruleMatch = line.match(
      /^(?:cuando|si)\s+(?:el\s+jugador\s+)?to(?:que|ca)\s+(?:a\s+)?(?:"([^"]+)"|'([^']+)'|“([^”]+)”|([^\s,]+))\s*,?\s*(.+)$/i,
    )
    if (ruleMatch) {
      const targetName = unquote(
        ruleMatch[1] ?? ruleMatch[2] ?? ruleMatch[3] ?? ruleMatch[4] ?? '',
      )
      const actionTexts = splitGameRuleActions(ruleMatch[5].trim())
      for (const actionText of actionTexts) {
        const normAction = normalizeText(actionText)
        const addScore = normAction.match(/^(?:suma|gana|da|añade)\s+(\d+)\s+puntos?$/)
        const subScore = normAction.match(/^(?:resta|quita|pierde)\s+(\d+)\s+puntos?$/)
        const subLife = normAction.match(/^(?:quita|resta|pierde)\s+(\d+)\s+vidas?$/)
        const addLife = normAction.match(/^(?:suma|gana|da|añade)\s+(\d+)\s+vidas?$/)
        const sayMsg = actionText.match(/^(?:diga|di|muestra|muestre)\s+(.+)$/i)

        let rule: GameRuleSpec | null = null
        if (addScore)
          rule = { targetName, effect: 'add-score', amount: Number(addScore[1]) }
        else if (subScore)
          rule = { targetName, effect: 'sub-score', amount: Number(subScore[1]) }
        else if (subLife)
          rule = { targetName, effect: 'sub-life', amount: Number(subLife[1]) }
        else if (addLife)
          rule = { targetName, effect: 'add-life', amount: Number(addLife[1]) }
        else if (sayMsg)
          rule = { targetName, effect: 'message', message: unquote(sayMsg[1]) }

        if (!rule) {
          throw new IsmaError(`No entiendo qué pasa al tocar '${targetName}'.`, {
            line: entry.number,
            hint: 'Prueba con "suma 10 puntos", "quita 1 vida" o "diga ¡Bien!".',
          })
        }
        game.rules.push(rule)
      }
      continue
    }

    const livesMatch = normalized.match(
      /(?:empieza\s+con|tienes?|vidas?:?)\s+(\d+)\s+vidas?/,
    )
    const winMatch = normalized.match(
      /(?:gana\s+(?:al\s+llegar\s+a|con)|meta\s+(?:de\s+)?|objetivo\s+(?:de\s+)?)(\d+)\s+puntos?/,
    )
    if (livesMatch || winMatch) {
      if (livesMatch)
        game.lives = Math.min(20, Math.max(1, Number(livesMatch[1])))
      if (winMatch)
        game.winScore = Math.min(100_000, Math.max(1, Number(winMatch[1])))
      continue
    }

    if (
      /(?:multijugador|en\s+red|sala\s+de\s+red|servidor\s+de\s+red)/i.test(
        normalized,
      )
    ) {
      const current = game.multiplayer ?? {
        enabled: true,
        room: 'sala-principal',
        maxPlayers: 4,
        mode: 'competitivo' as const,
      }
      const roomMatch = line.match(
        /sala(?:\s+de\s+red)?\s+(?:"([^"]+)"|'([^']+)'|"([^"]+)"|([^\s,]+))/i,
      )
      if (roomMatch) {
        const rawRoom = (
          roomMatch[1] ??
          roomMatch[2] ??
          roomMatch[3] ??
          roomMatch[4] ??
          ''
        ).trim()
        const cleanedRoom = rawRoom
          .toLocaleLowerCase('es')
          .replace(/[^a-z0-9-_]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 32)
        if (cleanedRoom) current.room = cleanedRoom
      }
      const maxPlayersMatch = normalized.match(
        /(?:para|maximo|hasta)\s+(\d+)\s+jugadores?/,
      )
      if (maxPlayersMatch) {
        current.maxPlayers = Math.min(
          8,
          Math.max(2, Number(maxPlayersMatch[1])),
        )
      }
      if (/cooperativo|coop/.test(normalized)) current.mode = 'cooperativo'
      else if (/competitivo|versus|duelo/.test(normalized))
        current.mode = 'competitivo'

      const serverMatch = line.match(
        /servidor(?:\s+de\s+red)?\s+(?:"([^"]+)"|'([^']+)'|"([^"]+)"|([^\s,]+))/i,
      )
      if (serverMatch) {
        const candidate = (
          serverMatch[1] ??
          serverMatch[2] ??
          serverMatch[3] ??
          serverMatch[4] ??
          ''
        ).trim()
        if (/^https?:\/\//i.test(candidate)) current.serverUrl = candidate
      }

      game.multiplayer = { ...current, enabled: true }
      continue
    }

    throw new IsmaError(`No entiendo esta regla del juego: '${line}'.`, {
      line: entry.number,
      hint: 'Prueba con "Pon al jugador ...", "Pon un objetivo ...", "Activa multijugador en red en sala "espacio"" o "Cuando el jugador toque ...".',
    })
  }

  if (game.entities.length === 0) {
    game.entities.push({
      name: 'Estrella',
      role: 'target',
      shape: 'estrella',
      color: '#f59e0b',
      speed: 3,
      behavior: 'fall',
      size: 18,
      count: 3,
    })
  }
  if (game.rules.length === 0) {
    for (const entity of game.entities) {
      game.rules.push(
        entity.role === 'target'
          ? { targetName: entity.name, effect: 'add-score', amount: 10 }
          : { targetName: entity.name, effect: 'sub-life', amount: 1 },
      )
    }
  }

  return game
}
