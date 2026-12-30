import { sql } from 'kysely'
import type { RawBuilder } from 'kysely'
import { abort } from '../errors.ts'
import { currentScope, request } from '../scope.ts'
import type { Scope } from '../scope.ts'
import { columnList, columnName, modelFrom, readInteger, writeValue } from './columns.ts'
import { currentDatabase, parameter } from './connection.ts'
import type { Statement } from './connection.ts'
import type { ModelClass, ModelDefinition } from './model.ts'
import { Relation } from './relations.ts'
import type { Exact, Loaded, RelationNames } from './relations.ts'

const OPERATORS = ['=', '!=', '<', '<=', '>', '>=', 'like', 'ilike', 'in', 'not in']
const DIRECTIONS = ['asc', 'desc']
const DEFAULT_PAGE_SIZE = 15

type Expression = RawBuilder<unknown>
type ItemOf<T> = NonNullable<T extends readonly (infer Item)[] ? Item : T>
type RelatedConditions<X> = X extends Relation<infer T, infer R> ? Conditions<ItemOf<T>, R> : never

/** Undefined when there are no conditions. Not a method, because its type would show Kysely to applications. */
let expressionOf: (conditions: Conditions<any, any>) => Expression | undefined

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
    const { related, ownKey, relatedKey } = Relation.linkOf(this.#model, name as string)
    const inner = new Conditions<unknown, unknown>(related, this.#level + 1)
    refine?.(inner as RelatedConditions<M[K]>)

    const refinement = expressionOf(inner)
    return this.#add(
      'and',
      sql`exists (
        select 1 from ${sql.id(inner.#model.table)} as ${sql.id(inner.#alias)}
        where ${inner.#column(relatedKey)} = ${this.#column(ownKey)}
        ${refinement === undefined ? sql`` : sql`and (${refinement})`}
      )`,
    )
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

export class Query<M, R> extends Conditions<M, R> {
  readonly #model: ModelDefinition
  readonly #madeIn: Scope['transaction']
  readonly #relations = new Set<string>()
  readonly #order: Expression[] = []
  #isOrderedById = false
  #limit: number | undefined

  constructor(model: ModelClass) {
    super(model)
    this.#model = model as ModelDefinition
    // A query changes itself, so one that is shared between requests would collect the conditions of all of them.
    this.#madeIn = currentScope(`${this.#model.name}.query()`).transaction
  }

  /** The name of the class of the models. */
  static modelName(query: Query<any, any>): string {
    return query.#model.name
  }

  with<const K extends readonly RelationNames<M>[]>(
    ...names: K & Exact<K>
  ): Query<M & { [P in K[number]]: Loaded<M[P]> }, R> {
    for (const name of names as readonly string[]) {
      Relation.linkOf(this.#model, name)
      this.#relations.add(name)
    }
    return this as Query<any, R>
  }

  orderBy(column: keyof R, direction: 'asc' | 'desc' = 'asc'): this {
    const name = columnName(this.#model, column as string)
    if (!DIRECTIONS.includes(direction)) throw new Error(`orderBy does not know the direction "${direction}".`)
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
    // Postgres can give rows without an order, or with equal values, in another order each time.
    const needsId = limit !== undefined && !this.#isOrderedById
    const order = needsId ? [...this.#order, sql.id('id')] : this.#order
    const rows = await this.#run(sql`
      select ${columnList(this.#model)} ${this.#from(required)}
      ${order.length === 0 ? sql`` : sql`order by ${sql.join(order)}`}
      ${limitedTo(limit)} offset ${parameter(offset)}
    `)
    const models = rows.map((row) => modelFrom(this.#model, row))
    for (const name of this.#relations) await Relation.load(models, name)
    return models as M[]
  }

  /** One row for each match, up to the limit. */
  #matches(): Expression {
    return sql`select 1 ${this.#from()} ${limitedTo(this.#limit)}`
  }

  #from(required?: Conditions<any, any>): Expression {
    const own = required && expressionOf(required)
    const others = expressionOf(this)
    const all = [own, others && sql`(${others})`].filter((expression) => expression !== undefined)
    const where = all.length === 0 ? sql`` : sql`where ${sql.join(all, sql` and `)}`
    return sql`from ${sql.id(this.#model.table)} as ${sql.id(aliasOf(0))} ${where}`
  }

  #run(statement: Statement) {
    return currentDatabase().run(statement, this.#madeIn)
  }
}

/**
 * A relationship can lead to a table that the query already reads, so each level has a name of its own. The name of the
 * table is not in it: another table can have the longer name, and Postgres cuts a long one off without an error.
 */
function aliasOf(level: number): string {
  return `t${level}`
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
