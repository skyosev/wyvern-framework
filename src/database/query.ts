import { sql } from 'kysely'
import { abort } from '../errors.ts'
import { currentScope, request } from '../scope.ts'
import type { Scope } from '../scope.ts'
import { columnList, columnName, columnOf, modelFrom, readInteger, writeValue } from './columns.ts'
import { currentDatabase, parameter } from './connection.ts'
import type { Statement } from './connection.ts'
import { loadInto } from './loading.ts'
import type { Load } from './loading.ts'
import type { ModelClass, ModelDefinition } from './model.ts'
import {
  aliasOf,
  checkDirection,
  checkDeclaration,
  conditionsOf,
  derive,
  firstOf,
  isFlat,
  keyColumn,
  matching,
  rowsOf,
  tableAt,
  targetOf,
  whereAll,
  withoutLastPick,
} from './related-rows.ts'
import type { Declaration, Expression, Rows } from './related-rows.ts'
import { declarationOf } from './relations.ts'
import type {
  AlwaysNames,
  chosen,
  FilterableNames,
  LoadedAs,
  LoadedNames,
  Names,
  One,
  RelatedOf,
  RelatedRow,
  RelationNames,
} from './relations.ts'

const OPERATORS = ['=', '!=', '<', '<=', '>', '>=', 'like', 'ilike', 'in', 'not in']
const DEFAULT_PAGE_SIZE = 15
/** The dot keeps it apart from every column of a model. */
const OWNER_KEY = 'owner.key'

type RelatedConditions<X> = Conditions<RelatedOf<X>, RelatedRow<X>>

/** Undefined when there are no conditions. Not a method, because its type would show Kysely to applications. */
export let expressionOf: (conditions: Conditions<any, any>) => Expression | undefined

export class Conditions<M, R> {
  readonly #model: ModelDefinition
  readonly #level: number
  readonly #alias: string
  readonly #conditions: { joinedWith: 'and' | 'or'; expression: Expression }[] = []

  static {
    expressionOf = (query) => {
      const parts = query.#conditions.flatMap(({ joinedWith, expression }) => [sql.raw(joinedWith), expression])
      // The word before the first condition joins it to nothing.
      return parts.length === 0 ? undefined : sql.join(parts.slice(1), sql` `)
    }
  }

  /** `level` counts the relationships between the query and these conditions. */
  constructor(model: ModelClass, level = 0) {
    this.#model = model as ModelDefinition
    this.#level = level
    this.#alias = aliasOf(level)
  }

  where<K extends keyof R>(column: K, value: R[K]): this
  where<K extends keyof R>(column: K, operator: '=' | '!=', value: R[K]): this
  where<K extends keyof R>(
    column: K,
    operator: '<' | '<=' | '>' | '>=' | 'like' | 'ilike',
    value: NonNullable<R[K]>,
  ): this
  where<K extends keyof R>(column: K, operator: 'in' | 'not in', values: readonly NonNullable<R[K]>[]): this
  where(group: (query: Conditions<M, R>) => unknown): this
  where(...condition: unknown[]): this {
    return this.#add('and', this.#expressionFor(condition))
  }

  orWhere<K extends keyof R>(column: K, value: R[K]): this
  orWhere<K extends keyof R>(column: K, operator: '=' | '!=', value: R[K]): this
  orWhere<K extends keyof R>(
    column: K,
    operator: '<' | '<=' | '>' | '>=' | 'like' | 'ilike',
    value: NonNullable<R[K]>,
  ): this
  orWhere<K extends keyof R>(column: K, operator: 'in' | 'not in', values: readonly NonNullable<R[K]>[]): this
  orWhere(group: (query: Conditions<M, R>) => unknown): this
  orWhere(...condition: unknown[]): this {
    return this.#add('or', this.#expressionFor(condition))
  }

  /** Finds the rows that have a related row, and with `refine` only a related row that matches it. */
  whereHas<K extends RelationNames<M>>(name: K, refine?: (query: RelatedConditions<M[K]>) => unknown): this {
    const declaration = declarationOf(this.#model, name as string)
    const searched = refine === undefined ? withoutLastPick(declaration) : declaration
    return this.#add('and', sql`exists ${relatedValue(sql`1`, searched, this.#level, refine)}`)
  }

  #add(joinedWith: 'and' | 'or', expression: Expression | undefined): this {
    if (expression !== undefined) this.#conditions.push({ joinedWith, expression })
    return this
  }

  #expressionFor(condition: unknown[]): Expression | undefined {
    const [first, second, third] = condition
    if (typeof first === 'function') {
      const group = new Conditions<M, R>(this.#model, this.#level)
      first(group)
      const expression = expressionOf(group)
      return expression && sql`(${expression})`
    }
    // The number of arguments decides, because a value can be the text of an operator.
    if (condition.length === 2) return this.#compare(first as string, '=', second)
    return this.#compare(first as string, second as string, third)
  }

  #compare(name: string, operator: string, value: unknown): Expression {
    const column = this.#column(name)
    if (!OPERATORS.includes(operator)) throw new Error(`where does not know the operator "${operator}".`)
    if (operator === 'in') return sql`${column} = any(${this.#listFor(name, value)})`
    if (operator === 'not in') return sql`${column} <> all(${this.#listFor(name, value)})`

    if (value === null && operator === '=') return sql`${column} is null`
    if (value === null && operator === '!=') return sql`${column} is not null`
    if (value === null || value === undefined) {
      throw new TypeError(`${this.#model.name}.${name} cannot be compared with ${value} by "${operator}".`)
    }
    return sql`${column} ${sql.raw(operator)} ${parameter(writeValue(this.#model, name, value))}`
  }

  /** One parameter for the whole list, so its length has no limit and an empty list needs no other SQL. */
  #listFor(name: string, values: unknown) {
    if (!Array.isArray(values) || values.includes(undefined) || values.includes(null)) {
      throw new TypeError(`${this.#model.name}.${name} needs a list without null and undefined.`)
    }
    return parameter(values.map((value) => writeValue(this.#model, name, value)))
  }

  #column(name: string): Expression {
    return sql.id(this.#alias, columnName(this.#model, name))
  }
}

/** `(select <what> …)` from the rows that are related to the row at `level`. */
function relatedValue(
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

/** What a callback gives back: only the model with what was loaded, because comparing two whole queries is slow. */
export interface Loads<N> {
  readonly [chosen]: N
}

/** The methods that load. `F` tells whether the query also has conditions, an order and a limit. */
export interface Loading<M, R, F extends boolean> {
  readonly [chosen]: M

  with<const K extends readonly string[]>(
    ...names: Names<K, RelationNames<M>>
  ): Next<F, M & LoadedNames<M, K[number] & keyof M>, R>
  with<K extends AlwaysNames<M>, N extends RelatedOf<M[K]>>(
    name: One<K>,
    refine: (query: Loader<RelatedOf<M[K]>, RelatedRow<M[K]>>) => Loads<N>,
  ): Next<F, M & { [P in K]: LoadedAs<M[P], N> }, R>
  with<K extends FilterableNames<M>, N extends RelatedOf<M[K]>>(
    name: One<K>,
    refine: (query: Query<RelatedOf<M[K]>, RelatedRow<M[K]>>) => Loads<N>,
  ): Next<F, M & { [P in K]: LoadedAs<M[P], N> }, R>
}

type Next<F extends boolean, M, R> = F extends true ? Query<M, R> : Loader<M, R>

/** What a callback gets that may load, and nothing else. */
export interface Loader<M, R> extends Loading<M, R, false> {}

export interface Page<M> {
  data: M[]
  currentPage: number
  lastPage: number
  perPage: number
  total: number
  prevPageUrl: string | null
  nextPageUrl: string | null
}

interface Selection {
  /** Joined with `and` to the whole group of the other conditions, so that no `orWhere` can reach past it. */
  required?: Conditions<any, any>
  limit?: number | undefined
  offset?: number
}

export let loadsOf: (query: Query<any, any>) => ReadonlyMap<string, Load>
/** Whether the query can leave out a row that it could have found. */
export let isNarrowed: (query: Query<any, any>) => boolean
/** The related models of each key, with the conditions, the order and the limit of the query. */
export let readFor: (
  query: Query<any, any>,
  declaration: Declaration,
  keys: readonly unknown[],
) => Promise<Map<unknown, Record<string, unknown>[]>>

export interface Query<M, R> extends Loading<M, R, true> {}
export class Query<M, R> extends Conditions<M, R> {
  readonly #model: ModelDefinition
  readonly #declaration: Declaration | undefined
  readonly #rows: Rows
  readonly #madeIn: Scope['transaction']
  readonly #loads = new Map<string, Load>()
  readonly #order: Expression[] = []
  #startsDescending = false
  #isOrderedById = false
  #limit: number | undefined

  static {
    // Not a member of the class, because its types come from the interface.
    Object.defineProperty(this.prototype, 'with', {
      value(this: Query<any, any>, ...args: unknown[]) {
        this.#with(args)
        return this
      },
    })
    loadsOf = (query) => query.#loads
    isNarrowed = (query) => query.#limit !== undefined || expressionOf(query) !== undefined
    readFor = (query, declaration, keys) => query.#readFor(declaration, keys)
  }

  /** With a declaration and its owner, the query reads only the related rows of this owner. */
  constructor(model: ModelClass, declaration?: Declaration, owner?: Record<string, unknown>) {
    super(model)
    this.#model = model as ModelDefinition
    this.#declaration = declaration
    this.#rows =
      declaration !== undefined && owner !== undefined
        ? rowsOf(declaration, 0, { one: sql`${parameter(owner[declaration.ownKey])}` })
        : { from: tableAt(this.#model, 0), where: [] }
    // A query changes itself, so one that is shared between requests would collect the conditions of all of them.
    this.#madeIn = currentScope(`${this.#model.name}.query()`).transaction
  }

  /** The name of the class of the models. */
  static modelName(query: Query<any, any>): string {
    return query.#model.name
  }

  #with(args: unknown[]): void {
    const [first, refine] = args
    if (typeof refine === 'function') {
      this.#load(first as string, refine as (query: Query<any, any>) => unknown)
      return
    }
    for (const name of args) this.#load(name as string)
  }

  #load(name: string, refine?: (query: Query<any, any>) => unknown): void {
    const hasCallback = refine !== undefined
    const load = this.#loads.get(name)
    if (load !== undefined) {
      if (!hasCallback && !load.hasCallback) return
      throw new Error(`with('${name}') is called twice, and one of the calls has a callback.`)
    }

    const declaration = declarationOf(this.#model, name)
    checkDeclaration(declaration)
    const child = new Query<any, any>(targetOf(declaration))
    if (refine !== undefined && refine(child) !== child) {
      throw new Error(`The callback of with('${name}') must return the query that it gets.`)
    }
    this.#loads.set(name, { child, hasCallback })
  }

  orderBy(column: keyof R, direction: 'asc' | 'desc' = 'asc'): this {
    const name = columnName(this.#model, column as string)
    checkDirection(direction)
    if (this.#order.length === 0) this.#startsDescending = direction === 'desc'
    this.#order.push(sql`${sql.id(name)} ${sql.raw(direction)}`)
    if (column === 'id') this.#isOrderedById = true
    return this
  }

  // The compiler explains the last overload, so an unknown column gets an error about the column.
  latest(this: Query<any, { createdAt: unknown }>, column?: keyof R): this
  latest(column: keyof R): this
  latest(column: keyof R = 'createdAt' as keyof R): this {
    return this.orderBy(column, 'desc')
  }

  limit(count: number): this {
    assertSize('limit', count, 0)
    this.#limit = count
    return this
  }

  get(): Promise<M[]> {
    return this.#read({ limit: this.#limit })
  }

  async first(): Promise<M | null> {
    const [model = null] = await this.#read({ limit: 1 })
    return model
  }

  async firstOrFail(): Promise<M> {
    return (await this.first()) ?? abort(404)
  }

  async find(id: number): Promise<M | null> {
    const required = new Conditions<unknown, { id: number }>(this.#model).where('id', id)
    const [model = null] = await this.#read({ required })
    return model
  }

  async findOrFail(id: number): Promise<M> {
    return (await this.find(id)) ?? abort(404)
  }

  async count(): Promise<number> {
    const [row] = await this.#run(sql`select count(*) as count from (${this.#matches()}) as matches`)
    return readInteger(row?.count, `The number of rows of ${this.#model.name}`)
  }

  async exists(): Promise<boolean> {
    const [row] = await this.#run(sql`select exists (${this.#matches()}) as found`)
    return row?.found as boolean
  }

  /** Reads the number of the page from `?page` of the current request. */
  async paginate(perPage: number = DEFAULT_PAGE_SIZE): Promise<Page<M>> {
    assertSize('paginate', perPage, 1)
    const { url } = request()
    // The first page also answers `?page=0` and a text that is not a number.
    const currentPage = parseWholeNumber(url.searchParams.get('page') ?? '') || 1
    const total = await this.count()
    const lastPage = Math.max(1, Math.ceil(total / perPage))
    const offset = (currentPage - 1) * perPage
    const rest = total - offset
    return {
      // `rest` ends the last page of a query that has a limit of its own.
      data: rest > 0 ? await this.#read({ limit: Math.min(perPage, rest), offset }) : [],
      currentPage,
      lastPage,
      perPage,
      total,
      prevPageUrl: currentPage > 1 ? pageUrl(url, currentPage - 1) : null,
      nextPageUrl: currentPage < lastPage ? pageUrl(url, currentPage + 1) : null,
    }
  }

  async #read({ required, limit, offset = 0 }: Selection): Promise<M[]> {
    const rows = await this.#run(this.#select({ required, limit, offset }))
    const models = rows.map((row) => modelFrom(this.#model, row))
    await loadInto(models, this, 'missing')
    return models as M[]
  }

  #select({ required, limit, offset }: Selection): Expression {
    const rows = this.#matchingRows(required)
    const columns = sql`${columnList(this.#model)}`
    if (this.#declaration !== undefined && limit !== undefined) {
      const part = sql`${parameter(limit)} offset ${parameter(offset)}`
      return firstOf(rows, 0, columns, this.#uniqueOrder(), this.#startsDescending, part)
    }

    const isOrdered = limit !== undefined || this.#order.length > 0
    const order = limit === undefined ? sql.join(this.#order) : this.#uniqueOrder()
    return sql`
      select ${columns} from ${rows.from} ${whereAll(conditionsOf(rows))}
      ${isOrdered ? sql`order by ${order}` : sql``}
      ${limitedTo(limit)} offset ${parameter(offset)}
    `
  }

  /** Postgres can give rows without an order, or with equal values, in another order each time. */
  #uniqueOrder(): Expression {
    return sql.join(this.#isOrderedById ? this.#order : [...this.#order, sql.id('id')])
  }

  async #readFor(
    declaration: Declaration,
    keys: readonly unknown[],
  ): Promise<Map<unknown, Record<string, unknown>[]>> {
    checkDeclaration(declaration)
    if (keys.length === 0) return new Map()

    const isText = columnOf(declaration.owner, declaration.ownKey).kind === 'text'
    const isPlain = this.#limit === undefined && !isText && isFlat(declaration)
    const statement = isPlain
      ? this.#selectByKeys(declaration, keys)
      : this.#selectForEachKey(declaration, keys, isText)
    const rowsByKey = Map.groupBy(await this.#run(statement), (row) => {
      const value = readInteger(row[OWNER_KEY], OWNER_KEY)
      return isPlain ? value : keys[value - 1]
    })
    return new Map([...rowsByKey].map(([key, rows]) => [key, rows.map((row) => modelFrom(this.#model, row))]))
  }

  /** The key of each row comes back as `owner.key`. */
  #selectByKeys(declaration: Declaration, keys: readonly unknown[]): Expression {
    const isWanted = (key: Expression) => sql`${key} = any(${parameter(keys)})`
    const rows = matching(rowsOf(declaration, 0, { many: isWanted }), this)
    return sql`
      select ${keyColumn(declaration, 0)} as ${sql.id(OWNER_KEY)}, ${columnList(this.#model)}
      from ${rows.from} ${whereAll(conditionsOf(rows))} order by ${this.#uniqueOrder()}
    `
  }

  /**
   * The position of the key in the list comes back as `owner.key`, and not the key itself: Postgres can find two texts
   * equal that JavaScript does not, and can give a text back in another spelling.
   */
  #selectForEachKey(declaration: Declaration, keys: readonly unknown[], isText: boolean): Expression {
    // A text column can also be a `uuid`, a `citext` or an enum, so the list takes its type from the column.
    const noKeys = sql`array(select ${keyColumn(declaration, 0)} from ${tableAt(declaration.related, 0)} limit 0)`
    const list = isText ? sql`${noKeys} || ${parameter(keys)}` : sql`${parameter(keys)}::bigint[]`
    const rows = matching(rowsOf(declaration, 0, { one: sql`o.key` }), this)
    const columns = sql`${columnList(this.#model)}`
    const order = this.#uniqueOrder()
    const rowsOfKey =
      this.#limit === undefined
        ? sql`(select ${columns} from ${rows.from} ${whereAll(conditionsOf(rows))})`
        : firstOf(rows, 0, columns, order, this.#startsDescending, sql`${parameter(this.#limit)}`)
    // Without the order outside too, Postgres does not promise that the rows keep it.
    return sql`
      select o.at as ${sql.id(OWNER_KEY)}, t0.* from unnest(${list}) with ordinality as o(key, at)
      cross join lateral ${rowsOfKey} as t0 order by ${order}
    `
  }

  /** One row for each match, up to the limit. */
  #matches(): Expression {
    const rows = this.#matchingRows()
    return sql`select 1 from ${rows.from} ${whereAll(conditionsOf(rows))} ${limitedTo(this.#limit)}`
  }

  #matchingRows(required?: Conditions<any, any>): Rows {
    return matching(this.#rows, ...(required === undefined ? [this] : [required, this]))
  }

  #run(statement: Expression) {
    return currentDatabase().run(statement as Statement, this.#madeIn)
  }
}

function limitedTo(limit: number | undefined): Expression {
  return limit === undefined ? sql`` : sql`limit ${parameter(limit)}`
}

function assertSize(method: string, size: number, smallest: number): void {
  if (!Number.isSafeInteger(size) || size < smallest) {
    throw new RangeError(`${method} needs a whole number of at least ${smallest}, not ${size}.`)
  }
}

/** Keeps the other values of the query string. */
function pageUrl(url: URL, page: number): string {
  const values = new URLSearchParams(url.searchParams)
  values.set('page', String(page))
  return `${url.pathname}?${values}`
}

/** Gives the whole number that a URL holds, when a `number` can hold it too. */
export function parseWholeNumber(text: string): number | undefined {
  const number = Number(text)
  return /^\d+$/.test(text) && Number.isSafeInteger(number) ? number : undefined
}
