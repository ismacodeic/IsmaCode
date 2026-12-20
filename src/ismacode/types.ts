export type IsmaScalar = string | number | boolean | null
export type IsmaRecord = { readonly [key: string]: IsmaValue }
export type IsmaValue = IsmaScalar | IsmaValue[] | IsmaRecord

export type IsmaFileSystem = {
  readText(path: string): string
  writeText(path: string, contents: string): void
}

export type ComparisonOperator =
  | 'igual'
  | 'distinto'
  | 'mayor'
  | 'menor'
  | 'mayor-o-igual'
  | 'menor-o-igual'
  | 'contiene'
  | 'no-contiene'
  | 'contiene-exacto'
  | 'no-contiene-exacto'
  | 'tiene-campo'
  | 'no-tiene-campo'
  | 'empieza-por'
  | 'termina-en'
  | 'esta-vacio'
  | 'no-esta-vacio'

export type ArithmeticOperator =
  'sumar' | 'restar' | 'multiplicar' | 'dividir' | 'modulo'

export type ConditionNode =
  | {
      kind: 'compare'
      left: Expression
      operator: ComparisonOperator
      right: Expression
    }
  | { kind: 'truthy'; value: Expression; negated?: boolean }
  | { kind: 'between'; value: Expression; min: Expression; max: Expression }
  | {
      kind: 'compound'
      operator: 'y' | 'o'
      left: ConditionNode
      right: ConditionNode
    }

export type Expression =
  | { kind: 'literal'; value: IsmaValue }
  | { kind: 'memory'; name: string }
  | { kind: 'maybe-memory'; name: string; raw: string }
  | { kind: 'list'; items: Expression[] }
  | { kind: 'object'; fields: Array<{ name: string; value: Expression } | { key: Expression; value: Expression }> }
  | { kind: 'count'; value: Expression; target?: 'list' | 'object' }
  | { kind: 'keys'; source: Expression }
  | {
      kind: 'index'
      source: Expression
      position: 'first' | 'last' | Expression
    }
  | { kind: 'field'; source: Expression; field: string }
  | {
      kind: 'calculation'
      left: Expression
      operator: ArithmeticOperator
      right: Expression
    }
  | { kind: 'call'; name: string; arguments: Expression[] }
  | { kind: 'random-number'; min: Expression; max: Expression }
  | { kind: 'random-item'; source: Expression }
  | {
      kind: 'transform'
      operation: 'mayusculas' | 'minusculas' | 'redondear' | 'longitud'
      value: Expression
    }
  | { kind: 'to-json'; value: Expression }
  | { kind: 'from-json'; value: Expression }

export type WebButtonAction =
  | { kind: 'message'; text: string }
  | { kind: 'counter'; label: string }
  | {
      kind: 'mutate'
      target: string
      mode: 'add' | 'sub' | 'set'
      value: IsmaScalar
    }

export type WebElementSpec =
  | { kind: 'hero'; title: string; subtitle?: string }
  | { kind: 'heading'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'card'; title: string; text: string; badge?: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'input'; name: string; label: string; placeholder?: string }
  | { kind: 'button'; label: string; action: WebButtonAction }
  | { kind: 'stat'; label: string; value: string }
  | { kind: 'component-use'; name: string; arguments: string[] }

export type WebComponentDef = {
  name: string
  parameters: string[]
  elements: WebElementSpec[]
  line: number
}

export type WebPageArtifact = {
  kind: 'web'
  title: string
  theme: 'claro' | 'oscuro'
  accent: string
  elements: WebElementSpec[]
  initialState?: Record<string, string | number | boolean>
}

export type GameShape =
  | 'nave'
  | 'estrella'
  | 'roca'
  | 'moneda'
  | 'circulo'
  | 'cuadrado'
  | 'corazon'
  | 'fantasma'

export type GameEntitySpec = {
  name: string
  role: 'target' | 'obstacle'
  shape: GameShape
  color: string
  speed: number
  behavior: 'fall' | 'random' | 'bounce' | 'chase'
  size: number
  count: number
}

export type GameRuleSpec = {
  targetName: string
  effect: 'add-score' | 'sub-score' | 'sub-life' | 'add-life' | 'message'
  amount?: number
  message?: string
}

export type GameMultiplayerSpec = {
  enabled: boolean
  room: string
  maxPlayers: number
  mode: 'cooperativo' | 'competitivo'
  serverUrl?: string
}

export type GameArtifact = {
  kind: 'game'
  title: string
  width: number
  height: number
  background: 'noche' | 'cielo' | 'espacio' | 'bosque' | 'oscuro' | 'claro'
  player: {
    name: string
    x: number
    y: number
    shape: GameShape
    color: string
    speed: number
    size: number
  }
  controls: 'flechas' | 'flechas-4' | 'wasd' | 'raton'
  entities: GameEntitySpec[]
  rules: GameRuleSpec[]
  lives: number
  winScore: number
  multiplayer?: GameMultiplayerSpec
}

export type ChartArtifact = {
  kind: 'chart'
  title: string
  chartType: 'barras' | 'lineas'
  items: Array<{ label: string; value: number }>
}

export type IsmaArtifact = WebPageArtifact | GameArtifact | ChartArtifact

export type MatchPattern =
  | { kind: 'value'; value: Expression }
  | { kind: 'range'; min: Expression; max: Expression }
  | { kind: 'compare'; operator: ComparisonOperator; value: Expression }
  | { kind: 'default' }

export type MatchCase = {
  pattern: MatchPattern
  body: Instruction[]
  line: number
}

export type SchemaFieldType =
  'texto' | 'numero' | 'booleano' | 'lista' | 'objeto'

export type SchemaFieldConstraint = {
  operator: ComparisonOperator
  value: Expression
}

export type SchemaFieldSpec = {
  name: string
  type: SchemaFieldType
  constraint?: SchemaFieldConstraint
  additionalConstraints?: SchemaFieldConstraint[]
}

export type PipelineStep =
  | { kind: 'filter'; condition: ConditionNode; alias?: string }
  | { kind: 'sort'; field?: string; direction: 'asc' | 'desc' }
  | { kind: 'take'; count: Expression }
  | { kind: 'skip'; count: Expression }
  | { kind: 'map-field'; field: string }
  | { kind: 'reverse' }

export type TestCaseResult = {
  name: string
  passed: boolean
  message?: string
  line: number
}

export type Instruction =
  | { kind: 'print'; text: string; line: number }
  | {
      kind: 'store'
      name: string
      value: Expression
      constant?: boolean
      line: number
    }
  | {
      kind: 'add-field'
      name: string
      field: string
      value: Expression
      line: number
    }
  | {
      kind: 'set-field'
      name: string
      field: string
      value: Expression
      line: number
    }
  | {
      kind: 'set-index'
      name: string
      position: Expression
      value: Expression
      line: number
    }
  | { kind: 'remove-field'; name: string; field: string; line: number }
  | {
      kind: 'change'
      name: string
      operator: ArithmeticOperator
      value: Expression
      line: number
    }
  | { kind: 'append'; name: string; value: Expression; line: number }
  | { kind: 'remove'; name: string; value: Expression; line: number }
  | { kind: 'call'; name: string; arguments: Expression[]; line: number }
  | { kind: 'return'; value: Expression; line: number }
  | {
      kind: 'file-read'
      path: string
      name: string
      format: 'text' | 'json'
      line: number
    }
  | {
      kind: 'file-write'
      path: string
      value: Expression
      format: 'text' | 'json'
      line: number
    }
  | { kind: 'repeat'; times: Expression; body: Instruction[]; line: number }
  | {
      kind: 'while'
      condition: ConditionNode
      left?: Expression
      operator?: ComparisonOperator
      right?: Expression
      body: Instruction[]
      line: number
    }
  | {
      kind: 'for-each'
      source: Expression
      itemName: string
      body: Instruction[]
      line: number
    }
  | {
      kind: 'range-loop'
      from: Expression
      to: Expression
      itemName: string
      body: Instruction[]
      line: number
    }
  | {
      kind: 'condition'
      condition: ConditionNode
      left?: Expression
      operator?: ComparisonOperator
      right?: Expression
      body: Instruction[]
      otherwise: Instruction[]
      line: number
    }
  | { kind: 'match'; subject: Expression; cases: MatchCase[]; line: number }
  | {
      kind: 'invariant'
      condition: ConditionNode
      description: string
      line: number
    }
  | {
      kind: 'try-catch'
      body: Instruction[]
      errorName?: string
      handler: Instruction[]
      line: number
    }
  | { kind: 'throw-error'; message: Expression; line: number }
  | { kind: 'test-block'; name: string; body: Instruction[]; line: number }
  | {
      kind: 'assert'
      condition: ConditionNode
      description: string
      line: number
    }
  | {
      kind: 'schema-define'
      name: string
      fields: SchemaFieldSpec[]
      line: number
    }
  | {
      kind: 'schema-validate'
      target: Expression
      schemaName: string
      line: number
    }
  | {
      kind: 'pipeline'
      source: Expression
      steps: PipelineStep[]
      targetName: string
      line: number
    }
  | {
      kind: 'event-listen'
      eventName: string
      payloadName?: string
      body: Instruction[]
      line: number
    }
  | {
      kind: 'event-emit'
      eventName: string
      payload?: Expression
      line: number
    }
  | {
      kind: 'timer'
      intervalSeconds: Expression
      count: Expression
      body: Instruction[]
      line: number
    }
  | { kind: 'table-create'; name: string; line: number }
  | { kind: 'table-insert'; table: string; value: Expression; line: number }
  | {
      kind: 'table-query'
      table: string
      field?: string
      operator?: ComparisonOperator
      value?: Expression
      targetName: string
      line: number
    }
  | { kind: 'web-component-define'; component: WebComponentDef; line: number }
  | {
      kind: 'web-create'
      title: string
      theme: 'claro' | 'oscuro'
      accent: string
      elements: WebElementSpec[]
      line: number
    }
  | { kind: 'web-add'; element: WebElementSpec; line: number }
  | { kind: 'game-create'; spec: GameArtifact; line: number }
  | {
      kind: 'chart-create'
      title: string
      chartType: 'barras' | 'lineas'
      items: Array<{ label: string; value: Expression }>
      line: number
    }

export type IsmaFunction = {
  name: string
  parameters: string[]
  body: Instruction[]
  line: number
}

export type Program = {
  instructions: Instruction[]
  functions: IsmaFunction[]
}

export type TraceMemoryChange = {
  name: string
  existedBefore: boolean
  valueBefore: IsmaValue | undefined
  existsAfter: boolean
  valueAfter: IsmaValue | undefined
}

export type TraceEvent =
  | {
      kind: 'instruction-start'
      instructionKind: Instruction['kind']
      line: number
      callDepth: number
    }
  | {
      kind: 'instruction-end'
      instructionKind: Instruction['kind']
      line: number
      callDepth: number
      memoryChanges: TraceMemoryChange[]
    }
  | { kind: 'output'; text: string; line: number; callDepth: number }
  | { kind: 'condition'; result: boolean; line: number; callDepth: number }
  | {
      kind: 'iteration'
      loop: 'repeat' | 'for-each' | 'while' | 'range' | 'timer'
      index: number
      total?: number
      line: number
      callDepth: number
    }
  | {
      kind: 'task-start'
      name: string
      arguments: IsmaValue[]
      line: number
      callDepth: number
    }
  | {
      kind: 'task-end'
      name: string
      result: IsmaValue | undefined
      line: number
      callDepth: number
    }
  | {
      kind: 'error'
      message: string
      instructionKind: Instruction['kind']
      line: number
      callDepth: number
    }
  | { kind: 'trace-limit'; limit: number }

export type ExecutionResult = {
  /** motor usado de verdad; sigue siendo opcional para aceptar resultados antiguos. */
  engineUsed?: 'jit' | 'interpreter'
  output: string[]
  memory: ReadonlyMap<string, IsmaValue>
  artifacts?: IsmaArtifact[]
  tests?: TestCaseResult[]
}
