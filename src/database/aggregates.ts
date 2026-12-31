import { sql } from 'kysely'
import { columnOf, readInteger } from './columns.ts'
import type { ColumnKind } from './columns.ts'
import type { ModelDefinition } from './model.ts'
import { columnAt, relatedExists, relatedValue, targetOf } from './related-rows.ts'
import type { Expression, Refine } from './related-rows.ts'
import { singleDeclarationOf } from './relations.ts'

/** What a query computes for each of its models from the related rows. */
export interface RelatedAggregate {
  /** The name on the model. */
  readonly property: string
  /** The relationship, and the column if there is one, such as `posts.votes`. Two of them can lead to one property. */
  readonly source: string
  readonly expression: Expression
  readonly hasCallback: boolean
  /** Turns what Postgres gives into the value of the property. */
  read(value: unknown): unknown
}

export type AggregateFunction = 'sum' | 'avg' | 'min' | 'max'

const SUMMED_KINDS = ['integer', 'decimal'] as const satisfies readonly ColumnKind[]
export type SummedKind = (typeof SUMMED_KINDS)[number]
/** Postgres has no `min` and `max` for them. */
const UNORDERED_KINDS = ['boolean', 'json'] as const satisfies readonly ColumnKind[]
export type UnorderedKind = (typeof UNORDERED_KINDS)[number]

export function countOf(model: ModelDefinition, name: string, refine?: Refine): RelatedAggregate {
  const property = `${name}Count`
  return {
    property,
    source: name,
    expression: relatedValue(sql`count(*)`, singleDeclarationOf(model, name, 'withCount', refine), 0, refine),
    hasCallback: refine !== undefined,
    read: (value) => readInteger(value, `${model.name}.${property}`),
  }
}

export function existenceOf(model: ModelDefinition, name: string): RelatedAggregate {
  return {
    property: `${name}Exists`,
    source: name,
    expression: relatedExists(singleDeclarationOf(model, name, 'withExists'), 0),
    hasCallback: false,
    read: (value) => value,
  }
}

export function columnAggregateOf(
  model: ModelDefinition,
  name: string,
  aggregate: AggregateFunction,
  column: string,
): RelatedAggregate {
  const declaration = singleDeclarationOf(model, name, `with${capitalized(aggregate)}`)
  const { model: target } = targetOf(declaration)
  checkColumn(target, aggregate, column)

  const { kind, format } = columnOf(target, column)
  const property = `${name}${capitalized(aggregate)}${capitalized(column)}`
  const isIntegerAverage = aggregate === 'avg' && kind === 'integer'
  const stored = columnAt({ model: target }, column, 1)
  return {
    property,
    source: `${name}.${column}`,
    expression: relatedValue(isIntegerAverage ? exactAverage(stored) : computed(aggregate, stored), declaration, 0),
    hasCallback: false,
    read(value) {
      if (value === null) return null
      return isIntegerAverage ? Number(value) : format.read(value, `${model.name}.${property}`)
    },
  }
}

function checkColumn(model: ModelDefinition, aggregate: AggregateFunction, column: string): void {
  const { kind, isHidden } = columnOf(model, column)
  // The value would reach the browser.
  if (isHidden) throw new Error(`${model.name}.${column} is a hidden column.`)

  const needsNumber = aggregate === 'sum' || aggregate === 'avg'
  const isPossible = needsNumber
    ? column !== 'id' && SUMMED_KINDS.some((each) => each === kind)
    : !UNORDERED_KINDS.some((each) => each === kind)
  if (!isPossible) {
    throw new Error(`with${capitalized(aggregate)} cannot take the column ${model.name}.${column}.`)
  }
}

function computed(aggregate: AggregateFunction, column: Expression): Expression {
  if (aggregate === 'sum') return sql`coalesce(sum(${column}), 0)`
  return sql`${sql.raw(aggregate)}(${column})`
}

/**
 * Postgres divides whole numbers to about 17 digits, and the `number` closest to that text is not always the one
 * closest to the average, for example for 11 / 9. The result has at least as many decimals as the values.
 */
function exactAverage(column: Expression): Expression {
  return sql`avg(${column}::numeric(60, 40))`
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}
