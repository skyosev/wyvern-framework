import { sql } from 'kysely'
import type { RawBuilder } from 'kysely'
import { columnName, columnOf } from './columns.ts'
import type { ColumnKind } from './columns.ts'
import type { ModelDefinition } from './model.ts'
import { Conditions, expressionOf } from './query.ts'

export type Expression = RawBuilder<unknown>

/** What a getter says about its relationship. */
export interface Declaration {
  readonly owner: ModelDefinition
  readonly related: ModelDefinition
  readonly ownKey: string
  readonly relatedKey: string
  /** Every related row has these values. */
  readonly fixed: Readonly<Record<string, unknown>>
  readonly isList: boolean
  /** A key without its row is an error. Only a `belongsTo` has this. */
  readonly isRequired: boolean
}

/** The key of one owner, or a condition that finds the rows of many. */
export type Match = { readonly one: Expression } | { readonly many: (key: Expression) => Expression }

export interface Rows {
  readonly from: unknown
  readonly where: readonly unknown[]
  /** Set while these are the rows of one key. It is not yet a condition in `where`. */
  readonly key?: { readonly column: Expression; readonly value: Expression } | undefined
}

const KEY_KINDS: readonly ColumnKind[] = ['integer', 'text']
const CONTENTS: Record<ColumnKind, string> = {
  integer: 'whole numbers',
  text: 'text',
  decimal: 'decimal numbers',
  boolean: 'booleans',
  json: 'JSON',
  timestamp: 'timestamps',
}

/** The related rows, in a table with the alias of the level. */
export function rowsOf(declaration: Declaration, level: number, match: Match): Rows {
  checkKeys(declaration)
  const { related, fixed } = declaration
  const column = keyColumn(declaration, level)
  const rows: Rows = {
    from: tableAt(related, level),
    where: 'many' in match ? [match.many(column)] : [],
    key: 'one' in match ? { column, value: match.one } : undefined,
  }

  const conditions = new Conditions<unknown, Record<string, unknown>>(related, level)
  for (const [name, value] of Object.entries(fixed)) conditions.where(name, value)
  return matching(rows, conditions)
}

/**
 * The two keys must be stored in the same way, and no fixed value can be missing.
 * Not in the constructor, because an error in a getter does not reach the application as it is.
 */
export function checkKeys({ owner, related, ownKey, relatedKey, fixed }: Declaration): void {
  // `create` would leave the column out, and the row could then lie outside its own relationship.
  const missing = Object.keys(fixed).find((name) => fixed[name] === undefined)
  if (missing !== undefined) {
    throw new Error(`${related.name}.${missing} cannot be undefined as a fixed value of a relationship.`)
  }

  const own = columnOf(owner, ownKey).kind
  const other = columnOf(related, relatedKey).kind
  if (own === other && KEY_KINDS.includes(own)) return

  const reason =
    own === other ? `both hold ${CONTENTS[own]}` : `one holds ${CONTENTS[own]} and the other ${CONTENTS[other]}`
  throw new Error(
    `${owner.name}.${ownKey} and ${related.name}.${relatedKey} cannot be the keys of a relationship, ` +
      `because ${reason}.`,
  )
}

export function keyColumn({ related, relatedKey }: Declaration, level: number): Expression {
  return sql.id(aliasOf(level), columnName(related, relatedKey))
}

export function tableAt(model: ModelDefinition, level: number): Expression {
  return sql`${sql.id(model.table)} as ${sql.id(aliasOf(level))}`
}

/**
 * A relationship can lead to a table that the query already reads, so each level has a name of its own. The name of the
 * table is not in it: another table can have the longer name, and Postgres cuts a long one off without an error.
 */
export function aliasOf(level: number): string {
  return `t${level}`
}

/** Only the rows that match each group of conditions. No `orWhere` in a group reaches past the other conditions. */
export function matching(rows: Rows, ...groups: Conditions<any, any>[]): Rows {
  const expressions = groups.map((group) => expressionOf(group)).filter((expression) => expression !== undefined)
  return { ...rows, where: [...rows.where, ...expressions.map((expression) => sql`(${expression})`)] }
}

/** `where`, with `key` as an equality: for a use that takes all rows. */
export function conditionsOf({ where, key }: Rows): readonly unknown[] {
  return key === undefined ? where : [sql`${key.column} = ${key.value}`, ...where]
}

export function whereAll(conditions: readonly unknown[]): Expression {
  return conditions.length === 0 ? sql`` : sql`where ${sql.join(conditions, sql` and `)}`
}

/**
 * `(select <what> … order by … limit …)`: for a use that takes the first rows.
 *
 * Without its key in the order, Postgres can walk a whole index of the other columns for an owner that has no rows. An
 * equality would take the key out of the order, because Postgres then knows that it is constant. A range does not. The
 * direction of the key is the one of the first column, so that an index on both still fits.
 */
export function firstOf(
  rows: Rows,
  level: number,
  what: Expression,
  order: Expression,
  isDescending: boolean,
  limit: Expression,
): Expression {
  const { from, where, key } = rows
  if (key === undefined) {
    const alias = sql.id(aliasOf(level))
    // `offset 0` makes Postgres find the rows before it looks at the order.
    return sql`(
      select ${what} from (select ${alias}.* from ${from} ${whereAll(where)} offset 0) as ${alias}
      order by ${order} limit ${limit}
    )`
  }

  const { column, value } = key
  const isInRange = sql`${column} between ${value} and ${value}`
  return sql`(
    select ${what} from ${from} ${whereAll([isInRange, ...where])}
    order by ${column} ${sql.raw(isDescending ? 'desc' : 'asc')}, ${order} limit ${limit}
  )`
}
