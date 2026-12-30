import { sql } from 'kysely'
import { currentScope } from '../scope.ts'
import { columnList, columnName, FROM_DATABASE, isHidden, modelFrom, readRow, writeValue } from './columns.ts'
import type { Column, Columns } from './columns.ts'
import { currentDatabase, parameter } from './connection.ts'
import type { Statement } from './connection.ts'
import { Query } from './query.ts'
import { Relation } from './relations.ts'
import type { Exact, loaded } from './relations.ts'

// Exist only as types. The row of a class is not reachable from its instance without them.
declare const row: unique symbol
declare const visible: unique symbol
declare const creatable: unique symbol

type Row<C> = { [K in keyof C]: C[K] extends Column<infer T, any> ? T : never }
type NamesWith<C, F> = {
  [K in keyof C]: C[K] extends Column<any, infer G> ? (G extends F ? K : never) : never
}[keyof C]
type Flat<T> = { [K in keyof T]: T[K] }
type Create<C> = Flat<
  { [K in NamesWith<C, { optional: false }>]: Row<C>[K] } & { [K in NamesWith<C, { optional: true }>]?: Row<C>[K] }
>
type Visible<C> = Omit<Row<C>, NamesWith<C, { hidden: true }>>

/** Only a class that `model` made matches it. */
export type ModelClass = abstract new (...args: any[]) => { readonly [row]: any }
type RowOf<Instance> = Instance extends { readonly [row]: infer R } ? R : never
/** The values that `create` of the model takes. */
export type CreateOf<Instance> = Instance extends { readonly [creatable]: infer V } ? V : never

/** A model class with what only the framework uses. */
export interface ModelDefinition {
  new (token: typeof FROM_DATABASE): { readonly [row]: any } & Record<string, unknown>
  readonly table: string
  readonly columns: Columns
}

/** The value after it is sent to the browser. */
export type Json<T> = unknown extends T
  ? T
  : T extends Date
    ? string
    : T extends string | number | boolean | null | undefined
      ? T
      : T extends (...args: any[]) => unknown
        ? never
        : T extends readonly (infer Item)[]
          ? Json<Item>[]
          : T extends { readonly [visible]: infer V }
            ? Flat<{ [K in keyof V]: Json<V[K]> } & JsonOfLoaded<T>>
            : T extends object
              ? { [K in keyof T]: Json<T[K]> }
              : never
type JsonOfLoaded<T> = {
  [K in keyof T as T[K] extends { readonly [loaded]: any } ? K : never]: T[K] extends { readonly [loaded]: infer V }
    ? Json<V>
    : never
}

class Model<C extends Columns> {
  declare readonly [row]: Row<C>
  declare readonly [visible]: Visible<C>
  declare readonly [creatable]: Create<C>

  constructor(token: typeof FROM_DATABASE) {
    if (token === FROM_DATABASE) return
    const { name } = new.target
    throw new TypeError(`new ${name}() is not possible, because a model is a row. Use ${name}.create({...}).`)
  }

  async update(values: Partial<Omit<Row<C>, 'id'>>): Promise<this> {
    const model = modelOf(this)
    // The type refuses an `id` only in an object that is written in the call.
    if ((values as { id?: unknown }).id !== undefined) throw new Error(`${model.name}.id cannot be changed by update.`)

    const { id } = this as unknown as { id: number }
    const changes = [...storedValues(model, values, ['updatedAt'])]
    const assignments = changes.map(([name, value]) => sql`${sql.id(name)} = ${parameter(value)}`)
    // Without a change, the statement still finds out whether the row exists.
    if (assignments.length === 0) assignments.push(sql`id = id`)

    const [updated] = await run(sql`
      update ${sql.id(model.table)} set ${sql.join(assignments)}
      where id = ${parameter(id)} returning ${columnList(model)}
    `)
    if (updated === undefined) throw new Error(`${model.name} ${id} cannot be updated, because its row is gone.`)
    return Object.assign(this, readRow(model, updated))
  }

  /** Does nothing when the row is already gone. */
  async delete(): Promise<void> {
    const { id } = this as unknown as { id: number }
    await run(sql`delete from ${sql.id(modelOf(this).table)} where id = ${parameter(id)}`)
  }

  only<const K extends readonly (keyof Visible<C> & keyof Row<C>)[]>(
    ...names: K & Exact<K>
  ): { [P in K[number]]: Row<C>[P] } {
    const model = modelOf(this)
    const values = this as unknown as Row<C>
    const picked = (names as K).map((name) => {
      if (isHidden(model, name as string)) throw new Error(`${model.name}.${String(name)} is a hidden column.`)
      return [name, values[name]]
    })
    return Object.fromEntries(picked)
  }

  /** What the browser gets: the visible columns and the loaded relationships. */
  toJSON(): unknown {
    const model = modelOf(this)
    const sent = Object.entries(this).flatMap(([name, value]): [string, unknown][] => {
      if (value instanceof Relation) return [[name, (value as unknown as { value: unknown }).value]]
      return Object.hasOwn(model.columns, name) && !isHidden(model, name) ? [[name, value]] : []
    })
    return Object.fromEntries(sent)
  }

  belongsTo<Related extends ModelClass, K extends keyof C & string>(
    related: Related,
    ownKey: K,
  ): Relation<
    null extends Row<C>[K] ? InstanceType<Related> | null : InstanceType<Related>,
    RowOf<InstanceType<Related>>
  > {
    return new Relation(this, { kind: 'belongsTo', related, ownKey, relatedKey: 'id' })
  }

  hasOne<Related extends ModelClass>(
    related: Related,
    relatedKey: keyof RowOf<InstanceType<Related>> & string,
  ): Relation<InstanceType<Related> | null, RowOf<InstanceType<Related>>> {
    return new Relation(this, { kind: 'hasOne', related, ownKey: 'id', relatedKey })
  }

  hasMany<Related extends ModelClass>(
    related: Related,
    relatedKey: keyof RowOf<InstanceType<Related>> & string,
  ): Relation<InstanceType<Related>[], RowOf<InstanceType<Related>>> {
    return new Relation(this, { kind: 'hasMany', related, ownKey: 'id', relatedKey })
  }
}

export interface ModelStatics<C extends Columns> {
  new (token: typeof FROM_DATABASE): Row<C> & Model<C>
  readonly table: string
  readonly columns: C
  query<T extends ModelClass>(this: T): Query<InstanceType<T>, Row<C>>
  find<T extends ModelClass>(this: T, id: number): Promise<InstanceType<T> | null>
  findOrFail<T extends ModelClass>(this: T, id: number): Promise<InstanceType<T>>
  create<T extends ModelClass>(this: T, values: Create<C>): Promise<InstanceType<T>>
}

/** A class for the rows of one table. `columns` gives the types, and the names in camelCase. */
export function model<const C extends Columns & { id: Column<number, any> }>(
  table: string,
  columns: C,
): ModelStatics<C> {
  for (const name of Object.keys(columns)) {
    if (Object.hasOwn(Model.prototype, name)) {
      throw new Error(`The table "${table}" cannot have the column "${name}", because models have a method "${name}".`)
    }
  }
  return class extends Model<C> {
    static readonly table = table
    static readonly columns = columns

    static query() {
      return new Query(this)
    }

    // `new Query` outside a scope would throw at the call, and its error would name `query()`.
    static async find(id: number) {
      currentScope(`${this.name}.find()`)
      return new Query(this).find(id)
    }

    static async findOrFail(id: number) {
      currentScope(`${this.name}.findOrFail()`)
      return new Query(this).findOrFail(id)
    }

    static async create(values: Create<C>) {
      const definition = this as unknown as ModelDefinition
      const stored = storedValues(definition, values, ['createdAt', 'updatedAt'])
      const names = sql.join([...stored.keys()].map((name) => sql.id(name)))
      const parameters = sql.join([...stored.values()].map(parameter))
      const [created] = await run(sql`
        insert into ${sql.id(table)} ${stored.size === 0 ? sql`default values` : sql`(${names}) values (${parameters})`}
        returning ${columnList(definition)}
      `)
      return modelFrom(definition, created as Record<string, unknown>)
    }
  } as unknown as ModelStatics<C>
}

function modelOf(instance: object): ModelDefinition {
  return instance.constructor as unknown as ModelDefinition
}

/** The names and values for the database. `undefined` counts as left out, and a timestamp then gets the time. */
function storedValues(model: ModelDefinition, values: object, timestamps: string[]): Map<string, unknown> {
  const now = new Date()
  const filled = timestamps.filter((name) => Object.hasOwn(model.columns, name)).map((name) => [name, now] as const)
  const given = Object.entries(values).filter(([, value]) => value !== undefined)
  return new Map(
    [...filled, ...given].map(([name, value]) => [columnName(model, name), writeValue(model, name, value)]),
  )
}

function run(statement: Statement) {
  return currentDatabase().run(statement)
}
