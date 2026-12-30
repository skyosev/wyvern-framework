import { sql } from 'kysely'
import { columnName, readInteger } from './columns.ts'
import type { Described } from './columns.ts'
import { currentDatabase, parameter } from './connection.ts'
import type { Statement } from './connection.ts'
import { setJoin } from './loading.ts'
import { isModel, storedValues } from './model.ts'
import { checkDeclaration, joinColumns, whereAll } from './related-rows.ts'
import type { Declaration, Expression } from './related-rows.ts'
import { refuseSetValues } from './relations.ts'

type StoredModel = Record<string, unknown>

/** The ids of the related models whose links a write has changed, in ascending order. */
export interface Changes {
  attached: number[]
  detached: number[]
  updated: number[]
}

/** One link that a write gets. */
interface Item {
  readonly id: number
  /** Also for a join row without values: beside another item for the same id, it is not clear which one counts. */
  readonly isJoinRow: boolean
  /** By the name of the column in the database. */
  readonly values: ReadonlyMap<string, unknown>
}

/** Not `id`, because a join table can have an `id` of its own. */
const LINK_ID = 'link.id'

/** The rows of the join table that have the key of one owner and the fixed values. No write touches another row. */
export class Links {
  readonly #declaration: Declaration
  readonly #owner: StoredModel
  readonly #table: Described
  /** The column of the join table that holds the id of the related model. */
  readonly #relatedKey: string
  /** The key of the owner and the fixed values, by the names of the columns in the database. */
  readonly #own: ReadonlyMap<string, unknown>

  constructor({ owner, declaration }: { owner: StoredModel; declaration: Declaration }) {
    checkDeclaration(declaration)
    const { table, relatedKey } = declaration.join!
    this.#declaration = declaration
    this.#owner = owner
    this.#table = table
    this.#relatedKey = relatedKey
    const own = { ...declaration.fixed, [declaration.relatedKey]: owner[declaration.ownKey] }
    this.#own = storedValues(table, own, [])
  }

  async attach(given: unknown): Promise<void> {
    await this.#insert(this.#itemsOf('attach', given), 'fail')
  }

  async attachMissing(given: unknown): Promise<Changes> {
    const items = this.#itemsOf('attachMissing', given)
    return currentDatabase().transaction(() => this.#link(items))
  }

  async detach(given: unknown): Promise<number> {
    const ids = listOf(given).map((item) => {
      const id = this.#idOf(item)
      if (id === undefined) throw this.#notAnItem('detach', 'an id or a model')
      return id
    })
    return ids.length === 0 ? 0 : (await this.#delete('= any', ids)).length
  }

  async sync(given: unknown): Promise<Changes> {
    const items = this.#itemsOf('sync', given)
    return currentDatabase().transaction(async () => {
      await this.#lockOwner()
      const detached = await this.#delete('<> all', items.map(({ id }) => id))
      return this.#link(items, detached)
    })
  }

  async toggle(given: unknown): Promise<Changes> {
    const items = this.#itemsOf('toggle', given)
    return currentDatabase().transaction(async () => {
      await this.#lockOwner()
      const detached = await this.#delete('= any', items.map(({ id }) => id))
      return this.#link(items.filter(({ id }) => !detached.includes(id)), detached)
    })
  }

  async updateJoin(item: unknown, given: StoredModel): Promise<boolean> {
    const id = this.#idOf(item)
    if (id === undefined) throw this.#notAnItem('updateJoin', 'an id or a model')
    if (given[this.#relatedKey] !== undefined) {
      throw new Error(`${this.#table.name}.${this.#relatedKey} names the link, so updateJoin cannot change it.`)
    }
    refuseSetValues(this.#declaration, 'updateJoin', given)

    const values = storedValues(this.#table, given, [])
    const { found } = await this.#writeExisting([{ id, isJoinRow: true, values }])
    return found.size > 0
  }

  /** Creates a related model and its link. */
  async create(values: object, join: StoredModel = {}): Promise<object> {
    refuseSetValues(this.#declaration, 'create', join, [this.#relatedKey])
    const joinValues = storedValues(this.#table, join, [])
    return currentDatabase().transaction(async () => {
      const model = (await this.#declaration.related.create(values)) as StoredModel
      const item = { id: model.id as number, isJoinRow: true, values: joinValues }
      const [row] = await this.#insert([item], 'fail')
      setJoin(model, this.#declaration, row!)
      return model
    })
  }

  /** Each id once. Everything that can be wrong with an item is found here, before the first statement. */
  #itemsOf(method: string, given: unknown): Item[] {
    const items = new Map<number, Item>()
    for (const each of listOf(given)) {
      const item = this.#itemOf(method, each)
      const same = items.get(item.id)
      if (same !== undefined && (same.isJoinRow || item.isJoinRow)) {
        throw new Error(`The list has more than one join row for ${this.#relatedKey} ${item.id}.`)
      }
      items.set(item.id, item)
    }
    // Two calls that insert the same links in opposite order would wait for each other, and Postgres would stop one.
    return [...items.values()].sort((a, b) => a.id - b.id)
  }

  #itemOf(method: string, given: unknown): Item {
    const alone = this.#idOf(given)
    if (alone !== undefined) return { id: alone, isJoinRow: false, values: new Map() }

    // A model of another class can have a column with the name of the key.
    const isJoinRow = typeof given === 'object' && given !== null && !isModel(given)
    const { [this.#relatedKey]: id, ...values } = (isJoinRow ? given : {}) as StoredModel
    if (!Number.isSafeInteger(id)) throw this.#notAnItem(method, 'an id, a model or a join row')
    refuseSetValues(this.#declaration, method, values)
    return { id: id as number, isJoinRow: true, values: storedValues(this.#table, values, []) }
  }

  /** Undefined for what is neither an id nor a related model. */
  #idOf(item: unknown): number | undefined {
    const id = item instanceof this.#declaration.related ? item.id : item
    return Number.isSafeInteger(id) ? (id as number) : undefined
  }

  #notAnItem(method: string, accepted: string): TypeError {
    const { related } = this.#declaration
    return new TypeError(`${method} needs ${accepted} that gives the ${this.#relatedKey} of a ${related.name}.`)
  }

  /** Two calls that lock the same owner run one after another. */
  async #lockOwner(): Promise<void> {
    const { owner, ownKey } = this.#declaration
    await run(sql`
      select 1 from ${sql.id(owner.table)}
      where ${sql.id(columnName(owner, ownKey))} = ${parameter(this.#owner[ownKey])} for no key update
    `)
  }

  /** Writes the given values to the links that exist, and inserts the others. */
  async #link(items: readonly Item[], detached: readonly number[] = []): Promise<Changes> {
    const present = await this.#writeExisting(items)
    // Without a unique index, an insert of an existing link would double it.
    const missing = items.filter(({ id }) => !present.found.has(id))
    const attached = this.#idsIn(await this.#insert(missing, 'skip'))

    // Another call has just made these links, with values of its own.
    const skipped = missing.filter(({ id }) => !attached.includes(id))
    const late = await this.#writeExisting(skipped)
    // Another unique index, or a link with other fixed values, is in the way. This insert makes Postgres name the
    // index. When the other link is gone by now, it succeeds.
    const blocked = skipped.filter(({ id }) => !late.found.has(id))
    attached.push(...this.#idsIn(await this.#insert(blocked, 'fail')))

    return {
      attached: ascending(attached),
      detached: ascending(detached),
      updated: ascending([...present.updated, ...late.updated]),
    }
  }

  /** Looks for the links, and updates those that have given values: one statement for each set of equal values. */
  async #writeExisting(items: readonly Item[]): Promise<{ found: Set<number>; updated: number[] }> {
    const found = new Set<number>()
    const updated: number[] = []
    // JSON would write an infinite time as `null`, and one of the two would then be stored for both.
    const keepInfinite = (_: string, value: unknown) =>
      typeof value === 'number' && !Number.isFinite(value) ? String(value) : value
    const groups = Map.groupBy(items, ({ values }) => JSON.stringify([...values], keepInfinite))
    for (const group of groups.values()) {
      const { values } = group[0]!
      const hasValues = values.size > 0
      const links = this.#where('= any', group.map(({ id }) => id))
      const rows = await run(
        hasValues
          ? sql`update ${this.#from} set ${this.#assignments(values)} ${links} returning ${this.#linkId}`
          : sql`select ${this.#linkId} from ${this.#from} ${links}`,
      )
      const ids = this.#idsIn(rows)
      for (const id of ids) found.add(id)
      if (hasValues) updated.push(...ids)
    }
    return { found, updated }
  }

  #assignments(values: ReadonlyMap<string, unknown>): Expression {
    // With a time that is a fixed value, the link would leave its own relationship.
    const times = ['updatedAt'].filter((name) => !Object.hasOwn(this.#declaration.fixed, name))
    const all = new Map([...storedValues(this.#table, {}, times), ...values])
    return sql.join([...all].map(([name, value]) => sql`${sql.id(name)} = ${parameter(value)}`))
  }

  /**
   * `whenLinked` says what happens when a unique index already has the link.
   * ponytail: a statement of Postgres takes 65,535 parameters, and each link needs one for each of its columns. A
   * longer list fails and changes nothing. Send it in several statements when a list gets that long.
   */
  async #insert(items: readonly Item[], whenLinked: 'skip' | 'fail'): Promise<StoredModel[]> {
    if (items.length === 0) return []

    const times = storedValues(this.#table, {}, ['createdAt', 'updatedAt'])
    const key = columnName(this.#table, this.#relatedKey)
    // The fixed values come after the times, because a time can be one of them.
    const rows = items.map(({ id, values }) => new Map([...times, ...this.#own, [key, id], ...values]))
    const names = [...new Set(rows.flatMap((row) => [...row.keys()]))]
    const valuesOf = (row: ReadonlyMap<string, unknown>) =>
      sql.join(names.map((name) => (row.has(name) ? parameter(row.get(name)) : sql`default`)))
    return run(sql`
      insert into ${this.#from} (${sql.join(names.map((name) => sql.id(name)))})
      values ${sql.join(rows.map((row) => sql`(${valuesOf(row)})`))}
      ${whenLinked === 'skip' ? sql`on conflict do nothing` : sql``}
      returning ${this.#linkId}, ${joinColumns(this.#table, 'link')}
    `)
  }

  async #delete(comparison: '= any' | '<> all', ids: readonly number[]): Promise<number[]> {
    return this.#idsIn(
      await run(sql`delete from ${this.#from} ${this.#where(comparison, ids)} returning ${this.#linkId}`),
    )
  }

  get #from(): Expression {
    return sql`${sql.id(this.#table.name)} as link`
  }

  get #relatedId(): Expression {
    return sql.id('link', columnName(this.#table, this.#relatedKey))
  }

  get #linkId(): Expression {
    return sql`${this.#relatedId} as ${sql.id(LINK_ID)}`
  }

  #where(comparison: '= any' | '<> all', ids: readonly number[]): Expression {
    const own = [...this.#own].map(([name, value]) =>
      value === null ? sql`${sql.id('link', name)} is null` : sql`${sql.id('link', name)} = ${parameter(value)}`,
    )
    return whereAll([...own, sql`${this.#relatedId} ${sql.raw(comparison)}(${parameter(ids)})`])
  }

  #idsIn(rows: readonly StoredModel[]): number[] {
    return rows.map((row) => readInteger(row[LINK_ID], `${this.#table.name}.${this.#relatedKey}`))
  }
}

function listOf(given: unknown): readonly unknown[] {
  return Array.isArray(given) ? given : [given]
}

/** Without a unique index, one id can have several links. */
function ascending(ids: readonly number[]): number[] {
  return [...new Set(ids)].sort((a, b) => a - b)
}

function run(statement: Expression): Promise<StoredModel[]> {
  return currentDatabase().run(statement as Statement)
}
