import { sql } from 'kysely'
import { abort } from '../errors.ts'
import { currentScope, request } from '../scope.ts'
import type { Scope } from '../scope.ts'
import { columnAggregateOf, countOf, existenceOf } from './aggregates.ts'
import type { AggregateFunction, RelatedAggregate } from './aggregates.ts'
import { columnList, columnOf, isTaken, modelFrom, readInteger, writeValue } from './columns.ts'
import { currentDatabase, parameter } from './connection.ts'
import { joinSetter, loadInto, setAggregate } from './loading.ts'
import type { Load } from './loading.ts'
import type { ModelClass, ModelDefinition, RowOf } from './model.ts'
import { parentExists } from './morph-to.ts'
import {
  checkDirection,
  columnAt,
  firstOf,
  fromRows,
  isFlat,
  joinColumnName,
  keyColumn,
  matching,
  orderedBy,
  relatedExists,
  relatedValue,
  rowsOf,
  sourceOf,
  storedName,
  tableAt,
  targetOf,
  whereAll,
} from './related-rows.ts'
import type { Declaration, Direction, Expression, Rows, Sorting, Target } from './related-rows.ts'
import { declarationOf, singleDeclarationOf } from './relations.ts'
import type {
  Aggregate,
  AggregatesOf,
  AlwaysNames,
  AnyNames,
  chosen,
  ExtremesOf,
  FilterableNames,
  InstanceOf,
  KindQueries,
  Known,
  LoadedAs,
  LoadedMorph,
  LoadedNames,
  morph,
  MorphNames,
  Names,
  One,
  RelatedOf,
  RelatedRow,
  RelationNames,
  SumsOf,
} from './relations.ts'

const EQUALITIES = ['=', '!='] as const
const ORDERINGS = ['<', '<=', '>', '>='] as const
const PATTERNS = ['like', 'ilike'] as const
const LISTS = ['in', 'not in'] as const
const COMPARISONS = [...EQUALITIES, ...ORDERINGS] as const
const OPERATORS: readonly string[] = [...COMPARISONS, ...PATTERNS, ...LISTS]

type Equality = (typeof EQUALITIES)[number]
type OrderOrPattern = (typeof ORDERINGS)[number] | (typeof PATTERNS)[number]
type ListOperator = (typeof LISTS)[number]
type Comparison = (typeof COMPARISONS)[number]

const DEFAULT_PAGE_SIZE = 15
/** The dot keeps it apart from every column of a model. */
const OWNER_KEY = 'owner.key'

type RelatedConditions<X> = Conditions<RelatedOf<X>, RelatedRow<X>>
/** The conditions for each kind of a relationship with several of them. */
type KindConditions<X> = X extends { readonly [morph]: { kinds: infer Kinds } }
  ? { [P in keyof Kinds]?: (query: Conditions<InstanceOf<Kinds[P]>, RowOf<InstanceOf<Kinds[P]>>>) => unknown }
  : never

/** Undefined when there are no conditions. Not a method, because its type would show Kysely to applications. */
export let expressionOf: (conditions: Conditions<any, any>) => Expression | undefined

export class Conditions<M, R> {
  readonly #target: Target
  readonly #level: number
  readonly #conditions: { joinedWith: 'and' | 'or'; expression: Expression }[] = []

  static {
    expressionOf = (query) => {
      const parts = query.#conditions.flatMap(({ joinedWith, expression }) => [sql.raw(joinedWith), expression])
      // The word before the first condition joins it to nothing.
      return parts.length === 0 ? undefined : sql.join(parts.slice(1), sql` `)
    }
  }

  /** `level` counts the relationships between the query and these conditions. */
  constructor(target: Target, level = 0) {
    this.#target = target
    this.#level = level
  }

  where<K extends keyof R & string>(column: K, value: R[K]): this
  where<K extends keyof R & string>(column: K, operator: Equality, value: R[K]): this
  where<K extends keyof R & string>(column: K, operator: OrderOrPattern, value: NonNullable<R[K]>): this
  where<K extends keyof R & string>(column: K, operator: ListOperator, values: readonly NonNullable<R[K]>[]): this
  where(group: (query: Conditions<M, R>) => unknown): this
  where(...condition: unknown[]): this {
    return this.#add('and', this.#expressionFor(condition))
  }

  orWhere<K extends keyof R & string>(column: K, value: R[K]): this
  orWhere<K extends keyof R & string>(column: K, operator: Equality, value: R[K]): this
  orWhere<K extends keyof R & string>(column: K, operator: OrderOrPattern, value: NonNullable<R[K]>): this
  orWhere<K extends keyof R & string>(column: K, operator: ListOperator, values: readonly NonNullable<R[K]>[]): this
  orWhere(group: (query: Conditions<M, R>) => unknown): this
  orWhere(...condition: unknown[]): this {
    return this.#add('or', this.#expressionFor(condition))
  }

  /**
   * Finds the rows that have a related row, and with a condition only a related row that matches it. With `kinds`, only
   * the kinds in it match.
   */
  whereHas<K extends MorphNames<M> & string>(name: K, kinds?: KindConditions<M[K]>): this
  whereHas<K extends RelationNames<M> & string>(name: K, refine?: (query: RelatedConditions<M[K]>) => unknown): this
  whereHas(name: string, condition?: any): this {
    return this.#add('and', this.#hasRelated(name, condition))
  }

  /** Finds exactly the rows that `whereHas` with the same arguments leaves out. */
  whereDoesntHave<K extends MorphNames<M> & string>(name: K, kinds?: KindConditions<M[K]>): this
  whereDoesntHave<K extends RelationNames<M> & string>(
    name: K,
    refine?: (query: RelatedConditions<M[K]>) => unknown,
  ): this
  whereDoesntHave(name: string, condition?: any): this {
    return this.#add('and', sql`not ${this.#hasRelated(name, condition)}`)
  }

  /** Compares the number of related rows, and with `refine` only of those that match it. */
  whereCount<K extends RelationNames<M> & string>(
    name: K,
    operator: Comparison,
    count: number,
    refine?: (query: RelatedConditions<M[K]>) => unknown,
  ): this {
    if (!COMPARISONS.includes(operator)) {
      throw new Error(`whereCount does not know the operator "${operator}".`)
    }
    assertSize('whereCount', count, 0)
    const declaration = singleDeclarationOf(this.#target.model, name, 'whereCount', refine)
    const found = relatedValue(sql`count(*)`, declaration, this.#level, refine)
    return this.#add('and', sql`${found} ${sql.raw(operator)} ${parameter(count)}`)
  }

  /** Never `null`, so that `not` in front of it finds the other rows. */
  #hasRelated(name: string, condition: any): Expression {
    const { declaration, morph } = declarationOf(this.#target.model, name, condition)
    if (morph !== undefined) return parentExists(morph, this.#level, condition)
    return relatedExists(declaration, this.#level, condition)
  }

  #add(joinedWith: 'and' | 'or', expression: Expression | undefined): this {
    if (expression !== undefined) this.#conditions.push({ joinedWith, expression })
    return this
  }

  #expressionFor(condition: unknown[]): Expression | undefined {
    const [first, second, third] = condition
    if (typeof first === 'function') {
      const group = new Conditions<M, R>(this.#target, this.#level)
      first(group)
      const expression = expressionOf(group)
      return expression && sql`(${expression})`
    }
    // The number of arguments decides, because a value can be the text of an operator.
    if (condition.length === 2) return this.#compare(first as string, '=', second)
    return this.#compare(first as string, second as string, third)
  }

  #compare(name: string, operator: string, value: unknown): Expression {
    const column = columnAt(this.#target, name, this.#level)
    if (!OPERATORS.includes(operator)) throw new Error(`where does not know the operator "${operator}".`)
    if (operator === 'in') return sql`${column} = any(${this.#listFor(name, value)})`
    if (operator === 'not in') return sql`${column} <> all(${this.#listFor(name, value)})`

    if (value === null && operator === '=') return sql`${column} is null`
    if (value === null && operator === '!=') return sql`${column} is not null`
    if (value === null || value === undefined) {
      throw new TypeError(`${this.#fullName(name)} cannot be compared with ${value} by "${operator}".`)
    }
    return sql`${column} ${sql.raw(operator)} ${parameter(this.#written(name, value))}`
  }

  /** One parameter for the whole list, so its length has no limit and an empty list needs no other SQL. */
  #listFor(name: string, values: unknown) {
    if (!Array.isArray(values) || values.includes(undefined) || values.includes(null)) {
      throw new TypeError(`${this.#fullName(name)} needs a list without null and undefined.`)
    }
    return parameter(values.map((value) => this.#written(name, value)))
  }

  #written(name: string, value: unknown): unknown {
    const { table, column } = sourceOf(this.#target, name)
    return writeValue(table, column, value)
  }

  #fullName(name: string): string {
    const { table, column } = sourceOf(this.#target, name)
    return `${table.name}.${column}`
  }
}

/** What a callback gives back: only the model with what was loaded, because comparing two whole queries is slow. */
export interface Loads<N> {
  readonly [chosen]: N
}

/** The methods that load. `F` tells whether the query also has conditions, an order and a limit. */
export interface Loading<M, R, F extends boolean> {
  readonly [chosen]: M

  with<K extends MorphNames<M> & string, const N extends KindQueries<M[K]>>(
    name: One<K>,
    kinds: N & Known<N, keyof KindQueries<M[K]>>,
  ): Next<F, M & LoadedMorph<M, K, N>, R>
  with<const K extends readonly string[]>(
    ...names: Names<K, AnyNames<M>>
  ): Next<F, M & LoadedNames<M, K[number] & keyof M>, R>
  with<K extends AlwaysNames<M> & string, N extends RelatedOf<M[K]>>(
    name: One<K>,
    refine: (query: Loader<RelatedOf<M[K]>, RelatedRow<M[K]>>) => Loads<N>,
  ): Next<F, M & { [P in K]: LoadedAs<M[P], N> }, R>
  with<K extends FilterableNames<M> & string, N extends RelatedOf<M[K]>>(
    name: One<K>,
    refine: (query: Query<RelatedOf<M[K]>, RelatedRow<M[K]>>) => Loads<N>,
  ): Next<F, M & { [P in K]: LoadedAs<M[P], N> }, R>

  withCount<K extends RelationNames<M> & string>(
    name: One<K>,
    refine?: (query: RelatedConditions<M[K]>) => unknown,
  ): Next<F, M & Aggregate<`${K}Count`, number>, R>
  withExists<K extends RelationNames<M> & string>(name: One<K>): Next<F, M & Aggregate<`${K}Exists`, boolean>, R>
  withSum<K extends RelationNames<M> & string, C extends keyof SumsOf<RelatedOf<M[K]>> & string>(
    name: One<K>,
    column: One<C>,
  ): Next<F, M & Aggregate<`${K}Sum${Capitalize<C>}`, SumsOf<RelatedOf<M[K]>>[C]>, R>
  withAvg<K extends RelationNames<M> & string, C extends keyof SumsOf<RelatedOf<M[K]>> & string>(
    name: One<K>,
    column: One<C>,
  ): Next<F, M & Aggregate<`${K}Avg${Capitalize<C>}`, SumsOf<RelatedOf<M[K]>>[C] | null>, R>
  withMin<K extends RelationNames<M> & string, C extends keyof ExtremesOf<RelatedOf<M[K]>> & string>(
    name: One<K>,
    column: One<C>,
  ): Next<F, M & Aggregate<`${K}Min${Capitalize<C>}`, ExtremesOf<RelatedOf<M[K]>>[C] | null>, R>
  withMax<K extends RelationNames<M> & string, C extends keyof ExtremesOf<RelatedOf<M[K]>> & string>(
    name: One<K>,
    column: One<C>,
  ): Next<F, M & Aggregate<`${K}Max${Capitalize<C>}`, ExtremesOf<RelatedOf<M[K]>>[C] | null>, R>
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

interface SelectedAggregate extends RelatedAggregate {
  /** Its name in the result. The dot keeps it apart from every column of a model. */
  readonly alias: string
}

/** A query that collects what to load into models that were already read. */
export let loaderOf: (model: ModelDefinition) => Query<any, any>
export let loadsOf: (query: Query<any, any>) => ReadonlyMap<string, Load>
export let aggregatesOf: (query: Query<any, any>) => ReadonlyMap<string, RelatedAggregate>
/** The present values of the aggregates by the name of their property, for each `id` whose row exists. */
export let readAggregates: (
  query: Query<any, any>,
  ids: readonly unknown[],
) => Promise<Map<unknown, ReadonlyMap<string, unknown>>>
/** Whether the query can leave out a row that it could have found. */
export let isNarrowed: (query: Query<any, any>) => boolean
/** The relationship whose related rows the query reads. Only for a query that was made from a declaration. */
export let declarationIn: (query: Query<any, any>) => Declaration
/** The related models of each key, with the conditions, the order and the limit of the query. */
export let readFor: (
  query: Query<any, any>,
  keys: readonly unknown[],
) => Promise<Map<unknown, Record<string, unknown>[]>>

export interface Query<M, R> extends Loading<M, R, true> {}
export class Query<M, R> extends Conditions<M, R> {
  readonly #model: ModelDefinition
  readonly #target: Target
  readonly #declaration: Declaration | undefined
  /** Of a model, of one owner, or of the key `o.key` when the query only says what to load. */
  readonly #rows: Rows
  /** Whether the query only says what to load, for a relationship or for models that were already read. */
  #onlyLoads: boolean
  readonly #madeIn: Scope['transaction']
  readonly #loads = new Map<string, Load>()
  /** By the name of the property. */
  readonly #aggregates = new Map<string, SelectedAggregate>()
  readonly #order: Sorting[] = []
  #isOrderedById = false
  #limit: number | undefined

  static {
    // Not members of the class, because their types come from the interface.
    const define = (method: string, run: (query: Query<any, any>, ...args: any[]) => void) =>
      Object.defineProperty(this.prototype, method, {
        value(this: Query<any, any>, ...args: unknown[]) {
          run(this, ...args)
          return this
        },
      })
    define('with', (query, ...args) => query.#with(args))
    define('withCount', (query, name, refine) => query.#addAggregate(countOf(query.#model, name, refine)))
    define('withExists', (query, name) => query.#addAggregate(existenceOf(query.#model, name)))
    const ofColumn = (aggregate: AggregateFunction) => (query: Query<any, any>, name: string, column: string) =>
      query.#addAggregate(columnAggregateOf(query.#model, name, aggregate, column))
    define('withSum', ofColumn('sum'))
    define('withAvg', ofColumn('avg'))
    define('withMin', ofColumn('min'))
    define('withMax', ofColumn('max'))
    loaderOf = (model) => {
      const query = new Query<any, any>(model)
      query.#onlyLoads = true
      return query
    }
    loadsOf = (query) => query.#loads
    aggregatesOf = (query) => query.#aggregates
    readAggregates = (query, ids) => query.#readAggregates(ids)
    isNarrowed = (query) => query.#limit !== undefined || expressionOf(query) !== undefined
    declarationIn = (query) => query.#declaration!
    readFor = (query, keys) => query.#readFor(keys)
  }

  /** Reads all rows of a model, or the related rows of a declaration: of `owner`, or of those that `readFor` gets. */
  constructor(source: ModelClass | Declaration, owner?: Record<string, unknown>) {
    const declaration = typeof source === 'function' ? undefined : source
    const target = declaration === undefined ? { model: source as ModelDefinition } : targetOf(declaration)
    super(target)
    this.#model = target.model
    this.#target = target
    this.#declaration = declaration
    this.#onlyLoads = declaration !== undefined && owner === undefined
    if (declaration === undefined) {
      this.#rows = { from: tableAt(this.#model, 0), where: [] }
    } else {
      const key = owner === undefined ? sql`o.key` : sql`${parameter(owner[declaration.ownKey])}`
      // Also for owners that are not known yet, so that `with` already throws for a getter that cannot be used.
      this.#rows = rowsOf(declaration, 0, { one: key })
    }
    // A query changes itself, so one that is shared between requests would collect the conditions of all of them.
    this.#madeIn = currentScope(`${this.#model.name}.query()`).transaction
  }

  /** The name of the class of the models. */
  static modelName(query: Query<any, any>): string {
    return query.#model.name
  }

  #with(args: unknown[]): void {
    const [first, second] = args
    // One callback, or an object with one for each kind.
    if (typeof second === 'function' || typeof second === 'object') {
      this.#load(first as string, second)
      return
    }
    for (const name of args) this.#load(name as string)
  }

  #load(name: string, refine?: any): void {
    const hasCallback = refine !== undefined
    const load = this.#loads.get(name)
    if (load !== undefined) {
      if (!hasCallback && !load.hasCallback) return
      throw new Error(`with('${name}') is called twice, and one of the calls has a callback.`)
    }

    const { declaration, morph } = declarationOf(this.#model, name, refine)
    if (morph === undefined) {
      this.#loads.set(name, { child: childFor(name, declaration, refine), hasCallback })
      return
    }

    const kinds = Object.keys(morph.kinds).map((kind) => [
      kind,
      childFor(name, morph.declarationOf(kind), refine?.[kind]),
    ])
    this.#loads.set(name, { morph, kinds: Object.fromEntries(kinds), hasCallback })
  }

  #addAggregate(added: RelatedAggregate): void {
    const { property, source, hasCallback } = added
    const same = this.#aggregates.get(property)
    if (same === undefined) {
      if (isTaken(this.#model, property)) throw new Error(`${this.#model.name} already has "${property}".`)
      this.#aggregates.set(property, { ...added, alias: `aggregate.${this.#aggregates.size}` })
      return
    }

    if (same.source !== source) {
      throw new Error(`${property} is asked for twice, from ${same.source} and from ${source}.`)
    }
    if (same.hasCallback || hasCallback) {
      throw new Error(`${property} is asked for twice, and one of the calls has a callback.`)
    }
  }

  /** Orders by a column, or by an aggregate that the query already has. A missing aggregate comes last. */
  orderBy(column: (keyof R | keyof AggregatesOf<M>) & string, direction: Direction = 'asc'): this {
    checkDirection(direction)
    const aggregate = this.#aggregates.get(column)
    this.#order.push(
      aggregate === undefined
        ? { column: sql.id(storedName(this.#target, column)), direction }
        : { column: sql.id(aggregate.alias), direction, nullsLast: true },
    )
    if (column === 'id') this.#isOrderedById = true
    return this
  }

  // The compiler explains the last overload, so an unknown column gets an error about the column.
  latest(this: Query<any, { createdAt: unknown }>, column?: keyof R & string): this
  latest(column: keyof R & string): this
  latest(column: keyof R & string = 'createdAt' as keyof R & string): this {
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
    const required = new Conditions<unknown, { id: number }>(this.#target).where('id', id)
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
    const models = rows.map(this.#reader())
    await loadInto(models, this, 'missing')
    return models as M[]
  }

  #select({ required, limit, offset }: Selection): Expression {
    const rows = this.#matchingRows(required)
    const columns = this.#columns()
    if (this.#declaration !== undefined && limit !== undefined) {
      const part = sql`${parameter(limit)} offset ${parameter(offset)}`
      return firstOf(rows, 0, columns, this.#uniqueOrder(), part)
    }

    const order = limit === undefined ? this.#order : this.#uniqueOrder()
    return sql`
      select ${columns} ${fromRows(rows)} ${orderedBy(order)}
      ${limitedTo(limit)} offset ${parameter(offset)}
    `
  }

  #columns(): Expression {
    const { model, join } = this.#target
    const joined = join === undefined ? [] : Object.keys(join.columns).map((name) => sql.id(joinColumnName(join, name)))
    return sql.join([columnList(model), ...joined, ...this.#aggregateColumns()])
  }

  #aggregateColumns(): Expression[] {
    return [...this.#aggregates.values()].map(({ expression, alias }) => sql`${expression} as ${sql.id(alias)}`)
  }

  /** Makes the model of each row of one result. */
  #reader(): (row: Record<string, unknown>) => Record<string, unknown> {
    const setJoin = this.#declaration && joinSetter(this.#declaration)
    return (row) => {
      const model = modelFrom(this.#model, row)
      for (const { property, alias, source, read } of this.#aggregates.values()) {
        setAggregate(model, property, read(row[alias]), source)
      }
      setJoin?.(model, row)
      return model
    }
  }

  async #readAggregates(ids: readonly unknown[]): Promise<Map<unknown, ReadonlyMap<string, unknown>>> {
    const rows = await this.#run(sql`
      select id, ${sql.join(this.#aggregateColumns())} from ${tableAt(this.#model, 0)}
      where id = any(${parameter(ids)})
    `)
    const aggregates = [...this.#aggregates.values()]
    const valuesOf = (row: Record<string, unknown>) =>
      new Map(aggregates.map(({ property, alias, read }) => [property, read(row[alias])]))
    return new Map(rows.map((row) => [readInteger(row.id, `${this.#model.name}.id`), valuesOf(row)]))
  }

  /** Postgres can give rows without an order, or with equal values, in another order each time. */
  #uniqueOrder(): readonly Sorting[] {
    return this.#isOrderedById ? this.#order : [...this.#order, { column: sql.id('id'), direction: 'asc' }]
  }

  async #readFor(keys: readonly unknown[]): Promise<Map<unknown, Record<string, unknown>[]>> {
    if (keys.length === 0) return new Map()

    const declaration = declarationIn(this)
    const isText = columnOf(declaration.owner, declaration.ownKey).kind === 'text'
    const isPlain = this.#limit === undefined && !isText && isFlat(declaration)
    const statement = isPlain
      ? this.#selectByKeys(declaration, keys)
      : this.#selectForEachKey(declaration, keys, isText)
    const rowsByKey = Map.groupBy(await this.#run(statement), (row) => {
      const value = readInteger(row[OWNER_KEY], OWNER_KEY)
      return isPlain ? value : keys[value - 1]
    })
    const read = this.#reader()
    return new Map([...rowsByKey].map(([key, rows]) => [key, rows.map(read)]))
  }

  /** The key of each row comes back as `owner.key`. */
  #selectByKeys(declaration: Declaration, keys: readonly unknown[]): Expression {
    const key = keyColumn(declaration, 0)
    const { from, where } = matching(this.#rows, this)
    return sql`
      select ${key} as ${sql.id(OWNER_KEY)}, ${this.#columns()}
      from ${from} ${whereAll([sql`${key} = any(${parameter(keys)})`, ...where])} ${orderedBy(this.#uniqueOrder())}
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
    const rows = matching(this.#rows, this)
    const columns = this.#columns()
    const order = this.#uniqueOrder()
    const rowsOfKey =
      this.#limit === undefined
        ? sql`(select ${columns} ${fromRows(rows)})`
        : firstOf(rows, 0, columns, order, sql`${parameter(this.#limit)}`)
    // Without the order outside too, Postgres does not promise that the rows keep it.
    return sql`
      select o.at as ${sql.id(OWNER_KEY)}, t0.* from unnest(${list}) with ordinality as o(key, at)
      cross join lateral ${rowsOfKey} as t0 ${orderedBy(order)}
    `
  }

  /** One row for each match, up to the limit. */
  #matches(): Expression {
    return sql`select 1 ${fromRows(this.#matchingRows())} ${limitedTo(this.#limit)}`
  }

  #matchingRows(required?: Conditions<any, any>): Rows {
    if (this.#onlyLoads) {
      throw new Error(`This query of ${this.#model.name} only says what to load with a model, so it cannot run.`)
    }
    return matching(this.#rows, ...(required === undefined ? [this] : [required, this]))
  }

  #run(statement: Expression) {
    return currentDatabase().run(statement, this.#madeIn)
  }
}

/** A query that only says what to load below the relationship `name`. */
function childFor(
  name: string,
  declaration: Declaration,
  refine?: (query: Query<any, any>) => unknown,
): Query<any, any> {
  const child = new Query<any, any>(declaration)
  if (refine !== undefined && refine(child) !== child) {
    throw new Error(`The callback of with('${name}') must return the query that it gets.`)
  }
  return child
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
