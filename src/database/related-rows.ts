import { sql } from 'kysely'
import type { RawBuilder } from 'kysely'
import { columnName, columnOf } from './columns.ts'
import type { ColumnKind } from './columns.ts'
import type { ModelDefinition } from './model.ts'
import { Conditions, expressionOf } from './query.ts'

export type Expression = RawBuilder<unknown>

/** Each step works on the rows that the step before it gives. */
export type Step =
  | { readonly kind: 'filtered'; readonly refine: (query: Conditions<any, any>) => unknown }
  | { readonly kind: 'one'; readonly order: (query: Order) => unknown }
  | { readonly kind: 'through'; readonly next: Declaration }

/** What a getter says about its relationship. */
export interface Declaration {
  readonly owner: ModelDefinition
  readonly related: ModelDefinition
  readonly ownKey: string
  readonly relatedKey: string
  /** Every related row has these values. */
  readonly fixed: Readonly<Record<string, unknown>>
  readonly steps: readonly Step[]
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
const DIRECTIONS: readonly string[] = ['asc', 'desc']

interface OrderedColumn {
  readonly name: string
  readonly direction: 'asc' | 'desc'
}

/** The order in which `one` looks at the rows. */
export class Order<R = any> {
  readonly #columns: OrderedColumn[]

  /** Adds what the methods get to `columns`. */
  constructor(columns: OrderedColumn[]) {
    this.#columns = columns
  }

  orderBy(column: keyof R, direction: 'asc' | 'desc' = 'asc'): this {
    checkDirection(direction)
    this.#columns.push({ name: column as string, direction })
    return this
  }

  latest(this: Order<{ createdAt: unknown }>, column?: keyof R): this
  latest(column: keyof R): this
  latest(column: keyof R = 'createdAt' as keyof R): this {
    return this.orderBy(column, 'desc')
  }
}

export function checkDirection(direction: string): void {
  if (!DIRECTIONS.includes(direction)) throw new Error(`orderBy does not know the direction "${direction}".`)
}

/** The relationship with one step more. A step can leave out the row that a `belongsTo` promises. */
export function derive(declaration: Declaration, step: Step, isList = declaration.isList): Declaration {
  return { ...declaration, steps: [...declaration.steps, step], isList, isRequired: false }
}

/** The model of the rows that the last step gives. */
export function targetOf({ related, steps }: Declaration): ModelDefinition {
  const last = steps.findLast((step) => step.kind === 'through')
  return last === undefined ? related : targetOf(last.next)
}

/** Whether each step only adds conditions. */
export function isFlat({ steps }: Declaration): boolean {
  return steps.every(({ kind }) => kind === 'filtered')
}

/**
 * Finds the same owners as `declaration`: a pick finds a row exactly when there is a row without null in its order.
 * Without the pick, Postgres can join the tables.
 */
function withoutLastPick(declaration: Declaration): Declaration {
  const last = declaration.steps.at(-1)
  if (last?.kind !== 'one') return declaration

  const refine = (rows: Conditions<any, any>) => {
    for (const { name } of decidingColumns(last.order).slice(0, -1)) rows.where(name, '!=', null)
  }
  return { ...declaration, steps: [...declaration.steps.slice(0, -1), { kind: 'filtered', refine }] }
}

/** The related rows, in a table with the alias of the level. */
export function rowsOf(declaration: Declaration, level: number, match: Match): Rows {
  checkDeclaration(declaration)
  const { related, fixed, steps } = declaration
  const column = keyColumn(declaration, level)
  const all: Rows = {
    from: tableAt(related, level),
    where: 'many' in match ? [match.many(column)] : [],
    key: 'one' in match ? { column, value: match.one } : undefined,
  }
  const conditions = new Conditions<unknown, Record<string, unknown>>(related, level)
  for (const [name, value] of Object.entries(fixed)) conditions.where(name, value)

  let rows = matching(all, conditions)
  let target = related
  for (const step of steps) {
    if (step.kind === 'filtered') {
      const refinement = new Conditions<any, any>(target, level)
      step.refine(refinement)
      rows = matching(rows, refinement)
    } else if (step.kind === 'one') {
      rows = firstRowOf(rows, target, level, step.order)
    } else {
      rows = rowsBehind(rows, target, level, step.next)
      target = targetOf(step.next)
    }
  }
  return rows
}

/** `(select <what> …)` from the rows that are related to the row at `level`. */
export function relatedValue(
  what: Expression,
  declaration: Declaration,
  level: number,
  refine?: (query: Conditions<any, any>) => unknown,
): Expression {
  const ownKey = sql.id(aliasOf(level), columnName(declaration.owner, declaration.ownKey))
  const refined = refine === undefined ? declaration : derive(declaration, { kind: 'filtered', refine })
  const rows = rowsOf(refined, level + 1, { one: ownKey })
  // Postgres turns an `exists` into a join, which is fast when the steps only add conditions. Any other step has a
  // subquery, and the join would run it for each pair of rows. An `offset` prevents the join.
  const withoutJoin = isFlat(declaration) ? sql`` : sql`offset 0`
  return sql`(select ${what} from ${rows.from} ${whereAll(conditionsOf(rows))} ${withoutJoin})`
}

/** Whether a row is related to the row at `level`, and with `refine` a row that matches it. */
export function relatedExists(
  declaration: Declaration,
  level: number,
  refine?: (query: Conditions<any, any>) => unknown,
): Expression {
  const searched = refine === undefined ? withoutLastPick(declaration) : declaration
  return sql`exists ${relatedValue(sql`1`, searched, level, refine)}`
}

/** The one row that `order` puts first. A row with null in a column of the order is never picked. */
function firstRowOf(rows: Rows, model: ModelDefinition, level: number, order: (query: Order) => unknown): Rows {
  const alias = aliasOf(level)
  const columns = decidingColumns(order).map(({ name, direction }) => ({
    column: sql.id(alias, columnName(model, name)),
    direction,
  }))
  const isPresent = columns.slice(0, -1).map(({ column }) => sql`${column} is not null`)
  const sorted = sql.join(columns.map(({ column, direction }) => sql`${column} ${sql.raw(direction)}`))
  const startsDescending = columns[0]!.direction === 'desc'
  const present: Rows = { ...rows, where: [...rows.where, ...isPresent] }
  const first = firstOf(present, level, sql`${sql.id(alias)}.*`, sorted, startsDescending, sql`1`)
  return { from: sql`${first} as ${sql.id(alias)}`, where: [] }
}

/** The columns that decide a pick. The last one is always `id`: it is unique, so nothing after it can decide. */
function decidingColumns(order: (query: Order) => unknown): OrderedColumn[] {
  const columns: OrderedColumn[] = []
  order(new Order(columns))
  const id = columns.findIndex(({ name }) => name === 'id')
  if (id !== -1) return columns.slice(0, id + 1)
  return [...columns, { name: 'id', direction: columns.at(-1)?.direction ?? 'asc' }]
}

/** The rows of `next` for all `rows` together, each of them once. */
function rowsBehind(rows: Rows, model: ModelDefinition, level: number, next: Declaration): Rows {
  const alias = sql.id(aliasOf(level))
  const ownKey = sql.id(aliasOf(level), columnName(model, next.ownKey))
  const where = whereAll(conditionsOf(rows))
  const picks = next.steps.some(({ kind }) => kind === 'one')
  if (!picks) {
    return rowsOf(next, level, { many: (key) => sql`${key} in (select ${ownKey} from ${rows.from} ${where})` })
  }

  // With `in`, the pick would give one row for all `rows` together, and not one for each of them.
  const picked = rowsOf(next, level + 1, { one: ownKey })
  const pickedAlias = sql.id(aliasOf(level + 1))
  return {
    from: tableAt(targetOf(next), level),
    where: [
      sql`${alias}.id in (
        select ${pickedAlias}.id from ${rows.from}
        cross join lateral (
          select ${pickedAlias}.* from ${picked.from} ${whereAll(conditionsOf(picked))}
        ) as ${pickedAlias} ${where}
      )`,
    ],
  }
}

/**
 * The two keys must be stored in the same way, and no fixed value can be missing. The same holds for each relationship
 * that a `through` leads to.
 * Not in the constructor, because an error in a getter does not reach the application as it is.
 */
export function checkDeclaration({ owner, related, ownKey, relatedKey, fixed, steps }: Declaration): void {
  for (const step of steps) {
    if (step.kind === 'through') checkDeclaration(step.next)
  }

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
