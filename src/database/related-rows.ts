import { sql } from 'kysely'
import type { RawBuilder } from 'kysely'
import { columnName, columnOf, isTaken } from './columns.ts'
import type { ColumnKind, Described } from './columns.ts'
import type { ModelDefinition } from './model.ts'
import { Conditions, expressionOf } from './query.ts'

export type Expression = RawBuilder<unknown>
export type Refine = (query: Conditions<any, any>) => unknown

/** Each step works on the rows that the step before it gives. */
export type Step =
  | { readonly kind: 'filtered'; readonly refine: Refine }
  | { readonly kind: 'one'; readonly order: (query: Order) => unknown }
  | { readonly kind: 'through'; readonly next: Declaration }

/** What a getter says about its relationship. */
export interface Declaration {
  readonly owner: ModelDefinition
  readonly related: ModelDefinition
  readonly ownKey: string
  /** The column that holds the key of the owner: of the related model, or of the join table if there is one. */
  readonly relatedKey: string
  /** Every related row has these values, or its join row if there is a join table. */
  readonly fixed: Readonly<Record<string, unknown>>
  /** `relatedKey` in it is the column that holds the `id` of the related model. */
  readonly join?: { readonly table: Described; readonly relatedKey: string }
  readonly steps: readonly Step[]
  readonly isList: boolean
  /** A key without its row is an error. Only a `belongsTo` has this. */
  readonly isRequired: boolean
}

/** The rows that a query reads: models, or models with their join rows. */
export interface Target {
  readonly model: ModelDefinition
  readonly join?: Described | undefined
}

/** The key of one owner, or a condition that finds the rows of many. */
export type Match = { readonly one: Expression } | { readonly many: (key: Expression) => Expression }

export interface Rows {
  readonly from: unknown
  readonly where: readonly unknown[]
  /** Set while these are the rows of one key. It is not yet a condition in `where`. */
  readonly key?: { readonly column: Expression; readonly value: Expression } | undefined
}

const KEY_KINDS = ['integer', 'text'] as const satisfies readonly ColumnKind[]
export type KeyKind = (typeof KEY_KINDS)[number]
const CONTENTS: Record<ColumnKind, string> = {
  integer: 'whole numbers',
  text: 'text',
  decimal: 'decimal numbers',
  boolean: 'booleans',
  json: 'JSON',
  timestamp: 'timestamps',
}
/** What the columns of the join table start with, in a query of the relationship. */
const JOIN_PREFIX = 'join.'
const DIRECTIONS = ['asc', 'desc'] as const
export type Direction = (typeof DIRECTIONS)[number]

interface OrderedColumn {
  readonly name: string
  readonly direction: Direction
}

/** One part of an `order by`. */
export interface Sorting {
  readonly column: Expression
  readonly direction: Direction
  readonly nullsLast?: boolean
}

/** The order in which `one` looks at the rows. */
export class Order<R = any> {
  readonly #columns: OrderedColumn[]

  /** Adds what the methods get to `columns`. */
  constructor(columns: OrderedColumn[]) {
    this.#columns = columns
  }

  orderBy(column: keyof R & string, direction: Direction = 'asc'): this {
    checkDirection(direction)
    this.#columns.push({ name: column, direction })
    return this
  }

  latest(this: Order<{ createdAt: unknown }>, column?: keyof R & string): this
  latest(column: keyof R & string): this
  latest(column: keyof R & string = 'createdAt' as keyof R & string): this {
    return this.orderBy(column, 'desc')
  }
}

export function checkDirection(direction: Direction): void {
  if (!DIRECTIONS.includes(direction)) throw new Error(`orderBy does not know the direction "${direction}".`)
}

/** The relationship with one step more. A step can leave out the row that a `belongsTo` promises. */
export function derive(declaration: Declaration, step: Step): Declaration {
  const addsList = step.kind === 'through' && step.next.isList
  const isList = step.kind !== 'one' && (declaration.isList || addsList)
  return { ...declaration, steps: [...declaration.steps, step], isList, isRequired: false }
}

/** The rows that the last step gives. */
export function targetOf(declaration: Declaration): Target {
  const last = declaration.steps.findLast((step) => step.kind === 'through')
  return last === undefined ? targetBeforeSteps(declaration) : targetOf(last.next)
}

function targetBeforeSteps({ related, join }: Declaration): Target {
  return { model: related, join: join?.table }
}

/** The table that has a column of the target, and the name of the column there. */
export function sourceOf({ model, join }: Target, name: string): { table: Described; column: string } {
  if (join === undefined || !name.startsWith(JOIN_PREFIX)) return { table: model, column: name }
  return { table: join, column: name.slice(JOIN_PREFIX.length) }
}

/** The name that a column has in a row of the target: `level` of the join table is `join.<its position>`. */
export function storedName(target: Target, name: string): string {
  const { table, column } = sourceOf(target, name)
  return table === target.join ? joinColumnName(table, column) : columnName(table, column)
}

/** The dot keeps it apart from every column of a model. A position is never so long that Postgres cuts it off. */
export function joinColumnName(table: Described, column: string): string {
  columnOf(table, column)
  return `${JOIN_PREFIX}${Object.keys(table.columns).indexOf(column)}`
}

/** All columns of the join table with this alias, with the names that they have in a row of the target. */
export function joinColumns(table: Described, alias: string): Expression {
  const columns = Object.keys(table.columns).map(
    (name) => sql`${sql.id(alias, columnName(table, name))} as ${sql.id(joinColumnName(table, name))}`,
  )
  return sql.join(columns)
}

/** The columns that the relationship fills itself. */
function setColumns({ relatedKey, fixed, join }: Declaration): string[] {
  const names = [relatedKey, ...Object.keys(fixed)]
  return join === undefined ? names : [...names, join.relatedKey]
}

/** What `join` of a related model holds. The two models have the keys, and the declaration has the fixed values. */
export function joinRowNames(declaration: Declaration): string[] {
  const { join } = declaration
  if (join === undefined) return []
  const known = setColumns(declaration)
  return Object.keys(join.table.columns).filter((name) => !known.includes(name))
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
  const { related, fixed, join, steps } = declaration
  let target = targetBeforeSteps(declaration)
  const column = keyColumn(declaration, level)
  const all: Rows = {
    from: join === undefined ? tableAt(related, level) : joinedTablesAt(related, join, level),
    where: 'many' in match ? [match.many(column)] : [],
    key: 'one' in match ? { column, value: match.one } : undefined,
  }
  const conditions = new Conditions<unknown, Record<string, unknown>>(target, level)
  for (const [name, value] of Object.entries(fixed)) conditions.where(nameInTarget(declaration, name), value)

  let rows = matching(all, conditions)
  for (const step of steps) {
    if (step.kind === 'filtered') {
      const refinement = new Conditions<any, any>(target, level)
      step.refine(refinement)
      rows = matching(rows, refinement)
    } else if (step.kind === 'one') {
      rows = firstRowOf(rows, target, level, step.order)
    } else {
      rows = rowsBehind(rows, target.model, level, step.next)
      target = targetOf(step.next)
    }
  }
  return rows
}

/** `(select <what> …)` from the rows that are related to the row at `level`. */
export function relatedValue(what: Expression, declaration: Declaration, level: number, refine?: Refine): Expression {
  const ownKey = columnAt({ model: declaration.owner }, declaration.ownKey, level)
  const refined = refine === undefined ? declaration : derive(declaration, { kind: 'filtered', refine })
  const rows = rowsOf(refined, level + 1, { one: ownKey })
  // Postgres turns an `exists` into a join, which is fast when the steps only add conditions. Any other step has a
  // subquery, and the join would run it for each pair of rows. An `offset` prevents the join.
  const withoutJoin = isFlat(declaration) ? sql`` : sql`offset 0`
  return sql`(select ${what} ${fromRows(rows)} ${withoutJoin})`
}

/** Whether a row is related to the row at `level`, and with `refine` a row that matches it. */
export function relatedExists(declaration: Declaration, level: number, refine?: Refine): Expression {
  const searched = refine === undefined ? withoutLastPick(declaration) : declaration
  return sql`exists ${relatedValue(sql`1`, searched, level, refine)}`
}

/** The one row that `order` puts first. A row with null in a column of the order is never picked. */
function firstRowOf(rows: Rows, target: Target, level: number, order: (query: Order) => unknown): Rows {
  const alias = sql.id(aliasOf(level))
  const sorted = decidingColumns(order).map(({ name, direction }) => ({
    column: columnAt(target, name, level),
    direction,
  }))
  const isPresent = sorted.slice(0, -1).map(({ column }) => sql`${column} is not null`)
  const present: Rows = { ...rows, where: [...rows.where, ...isPresent] }
  return { from: sql`${firstOf(present, level, sql`${alias}.*`, sorted, sql`1`)} as ${alias}`, where: [] }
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
  const ownKey = columnAt({ model }, next.ownKey, level)
  const picks = next.steps.some(({ kind }) => kind === 'one')
  if (!picks) {
    return rowsOf(next, level, { many: (key) => sql`${key} in (select ${ownKey} ${fromRows(rows)})` })
  }

  // With `in`, the pick would give one row for all `rows` together, and not one for each of them.
  const picked = rowsOf(next, level + 1, { one: ownKey })
  const pickedAlias = sql.id(aliasOf(level + 1))
  return {
    from: tableAt(targetOf(next).model, level),
    where: [
      sql`${alias}.id in (
        select ${pickedAlias}.id from ${rows.from}
        cross join lateral (
          select ${pickedAlias}.* ${fromRows(picked)}
        ) as ${pickedAlias} ${whereAll(conditionsOf(rows))}
      )`,
    ],
  }
}

/**
 * The two keys must be stored in the same way, and no fixed value can be missing. The same holds for each relationship
 * that a `through` leads to.
 * Not in the constructor, because an error in a getter does not reach the application as it is.
 */
export function checkDeclaration(declaration: Declaration): void {
  const { owner, related, ownKey, relatedKey, fixed, join, steps } = declaration
  for (const step of steps) {
    if (step.kind === 'through') checkDeclaration(step.next)
  }

  // `create` would leave the column out, and the row could then lie outside its own relationship.
  const missing = Object.keys(fixed).find((name) => fixed[name] === undefined)
  if (missing !== undefined) {
    const { name } = join?.table ?? related
    throw new Error(`${name}.${missing} cannot be undefined as a fixed value of a relationship.`)
  }
  if (join !== undefined) {
    checkJoin(declaration, join)
    return
  }

  const own = columnOf(owner, ownKey).kind
  const other = columnOf(related, relatedKey).kind
  if (own === other && KEY_KINDS.some((kind) => kind === own)) return

  const reason =
    own === other ? `both hold ${CONTENTS[own]}` : `one holds ${CONTENTS[own]} and the other ${CONTENTS[other]}`
  throw new Error(
    `${owner.name}.${ownKey} and ${related.name}.${relatedKey} cannot be the keys of a relationship, ` +
      `because ${reason}.`,
  )
}

function checkJoin(declaration: Declaration, { table, relatedKey }: NonNullable<Declaration['join']>): void {
  const keys = [declaration.relatedKey, relatedKey]
  const areWholeNumbers = keys.every((name) => columnOf(table, name).kind === 'integer')
  if (!areWholeNumbers || declaration.relatedKey === relatedKey) {
    throw new Error(
      `${table.name}.${declaration.relatedKey} and ${table.name}.${relatedKey} cannot be the keys of a join table, ` +
        'because they must be two different columns with whole numbers.',
    )
  }

  const { related } = declaration
  if (joinRowNames(declaration).length > 0 && isTaken(related, 'join')) {
    throw new Error(`${related.name} already has "join", so it cannot have a join row.`)
  }
}

/** `undefined` counts as left out. A column can have the name of a method that every object inherits. */
export function isGiven(values: object, name: string): boolean {
  return Object.hasOwn(values, name) && (values as Record<string, unknown>)[name] !== undefined
}

/** The types refuse these names too, but only in an object that is written in the call. */
export function refuseSetValues(declaration: Declaration, method: string, values: object): void {
  const { related } = declaration
  const refused = setColumns(declaration).find((name) => isGiven(values, name))
  if (refused === undefined) return
  throw new Error(`The relationship to ${related.name} sets ${refused} itself, so ${method} cannot take it.`)
}

/** The name in the target of a column that the declaration names: with a join table, the column is in that table. */
function nameInTarget({ join }: Declaration, name: string): string {
  return join === undefined ? name : JOIN_PREFIX + name
}

export function keyColumn(declaration: Declaration, level: number): Expression {
  const name = nameInTarget(declaration, declaration.relatedKey)
  return columnAt(targetBeforeSteps(declaration), name, level)
}

export function columnAt(target: Target, name: string, level: number): Expression {
  return sql.id(aliasOf(level), storedName(target, name))
}

export function tableAt(model: ModelDefinition, level: number): Expression {
  return sql`${sql.id(model.table)} as ${sql.id(aliasOf(level))}`
}

/**
 * Each row of the related table with each of its join rows, as one table. The names of the join columns keep them apart
 * from the columns of the related table, and they stay when a pick or a limit puts the rows into another `select`.
 */
function joinedTablesAt(
  related: ModelDefinition,
  { table, relatedKey }: NonNullable<Declaration['join']>,
  level: number,
): Expression {
  return sql`(
    select r.*, ${joinColumns(table, 'j')} from ${sql.id(related.table)} as r
    inner join ${sql.id(table.name)} as j on ${sql.id('j', columnName(table, relatedKey))} = r.id
  ) as ${sql.id(aliasOf(level))}`
}

/**
 * A relationship can lead to a table that the query already reads, so each level has a name of its own. The name of the
 * table is not in it: another table can have the longer name, and Postgres cuts a long one off without an error.
 */
function aliasOf(level: number): string {
  return `t${level}`
}

/** Only the rows that match each group of conditions. No `orWhere` in a group reaches past the other conditions. */
export function matching(rows: Rows, ...groups: Conditions<any, any>[]): Rows {
  const expressions = groups.map((group) => expressionOf(group)).filter((expression) => expression !== undefined)
  return { ...rows, where: [...rows.where, ...expressions.map((expression) => sql`(${expression})`)] }
}

/** `where`, with `key` as an equality: for a use that takes all rows. */
function conditionsOf({ where, key }: Rows): readonly unknown[] {
  return key === undefined ? where : [sql`${key.column} = ${key.value}`, ...where]
}

export function whereAll(conditions: readonly unknown[]): Expression {
  return conditions.length === 0 ? sql`` : sql`where ${sql.join(conditions, sql` and `)}`
}

/** `from … where …`, for a use that takes all rows. */
export function fromRows(rows: Rows): Expression {
  return sql`from ${rows.from} ${whereAll(conditionsOf(rows))}`
}

/** `order by …`, or nothing without an order. */
export function orderedBy(order: readonly Sorting[]): Expression {
  if (order.length === 0) return sql``
  const parts = order.map(
    ({ column, direction, nullsLast }) => sql`${column} ${sql.raw(nullsLast ? `${direction} nulls last` : direction)}`,
  )
  return sql`order by ${sql.join(parts)}`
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
  order: readonly Sorting[],
  limit: Expression,
): Expression {
  const { from, where, key } = rows
  if (key === undefined) {
    const alias = sql.id(aliasOf(level))
    // `offset 0` makes Postgres find the rows before it looks at the order.
    return sql`(
      select ${what} from (select ${alias}.* from ${from} ${whereAll(where)} offset 0) as ${alias}
      ${orderedBy(order)} limit ${limit}
    )`
  }

  const { column, value } = key
  const isInRange = sql`${column} between ${value} and ${value}`
  return sql`(
    select ${what} from ${from} ${whereAll([isInRange, ...where])}
    ${orderedBy([{ column, direction: order[0]!.direction }, ...order])} limit ${limit}
  )`
}
