import { sql } from 'kysely'
import { currentScope } from '../scope.ts'
import { columnList, columnName, FROM_DATABASE, isHidden, modelFrom, readRow, writeValue } from './columns.ts'
import type { Column, Columns, Described, Flags } from './columns.ts'
import { currentDatabase, parameter } from './connection.ts'
import type { Statement } from './connection.ts'
import type { JoinRow, JoinTable, SentJoin } from './join-tables.ts'
import { loadInto, sentWith, whileChanging } from './loading.ts'
import { loadedMorphs, MorphTo } from './morph-to.ts'
import { Query } from './query.ts'
import type { Loader, Loads } from './query.ts'
import { derive } from './related-rows.ts'
import type { Declaration } from './related-rows.ts'
import { ManyToMany, Relation, Writable } from './relations.ts'
import type { aggregates, CheckFixed, Exact, FixedIn, KeysLike, Known, loaded } from './relations.ts'

// Exist only as types. The row of a class is not reachable from its instance without them.
declare const row: unique symbol
declare const visible: unique symbol
declare const creatable: unique symbol
declare const keys: unique symbol
export declare const sums: unique symbol
export declare const extremes: unique symbol

type Row<C> = { [K in keyof C]: C[K] extends Column<infer T, any> ? T : never }
type NamesWith<C, F> = {
  [K in keyof C]: C[K] extends Column<any, infer G> ? (G extends F ? K : never) : never
}[keyof C]
type Flat<T> = { [K in keyof T]: T[K] }
type Create<C> = Flat<
  { [K in NamesWith<C, { optional: false }>]: Row<C>[K] } & { [K in NamesWith<C, { optional: true }>]?: Row<C>[K] }
>
type Visible<C> = Omit<Row<C>, NamesWith<C, { hidden: true }>>
type Sums<C> = {
  [K in keyof C as C[K] extends Column<any, infer G extends Flags>
    ? G['hidden'] extends true
      ? never
      : [G['sum']] extends [never]
        ? never
        : K
    : never]: C[K] extends Column<any, infer G extends Flags> ? G['sum'] : never
}
type Extremes<C> = {
  [K in keyof C as C[K] extends Column<any, infer G extends Flags>
    ? G['hidden'] extends true
      ? never
      : G['extreme'] extends true
        ? K
        : never
    : never]: C[K] extends Column<infer T, any> ? T : never
}
/** The columns that can be a key of a relationship, with the way in which they store it. */
type Keys<C> = {
  [K in keyof C as C[K] extends Column<any, infer G extends Flags> ? (G['key'] extends 'none' ? never : K) : never]:
    C[K] extends Column<any, infer G extends Flags> ? G['key'] : never
}
type NumberKeys<C> = KeysLike<Keys<C>, 'number'>
/** The text columns with a fixed list of values. */
type KindColumns<C> = {
  [K in keyof C]: C[K] extends Column<infer T, infer G extends Flags>
    ? G['key'] extends 'text'
      ? string extends T
        ? never
        : K
      : never
    : never
}[keyof C]
/** The values without the ones that a relationship sets. */
type Missing<V, K> = Flat<Omit<V, K & PropertyKey>>

// The types of `belongsToMany`. `Own` and `Key` are the columns of the join table with the ids of the owner and of the
// related model, `W` has the fixed values, and `Known` is the names of all of them. They stand here and are not
// exported, because an application that emits declarations could not name them.
/** The join row without what the two models and the declaration already hold. */
type JoinOf<C, Known> = Omit<Row<C>, Known & PropertyKey>
type Joined<M, C, Known> = [keyof JoinOf<C, Known>] extends [never]
  ? M
  : M & JoinRow<Flat<JoinOf<C, Known>>, Missing<Visible<C>, Known>>
/** The columns that a query of the relationship can name. */
type JoinedColumns<R, C> = R & { [K in keyof C & string as `join.${K}`]: Row<C>[K] }
type RequiredNames<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? never : K }[keyof T]
type StillRequired<C, Known> = Exclude<RequiredNames<Create<C>>, Known>
/** What a write takes for one link. An id or a model alone is enough only when the join row needs nothing else. */
type JoinItem<M, C, Own, Key, W> =
  | Missing<Create<C>, Own | keyof W>
  | ([StillRequired<C, Own | Key | keyof W>] extends [never] ? number | M : never)
/** The second argument of `create`, which can be left out only when the join row needs nothing. */
type JoinArgument<C, Known> = [StillRequired<C, Known>] extends [never]
  ? [join?: Missing<Create<C>, Known>]
  : [join: Missing<Create<C>, Known>]

/** Only a class that `model` made matches it. */
export type ModelClass = abstract new (...args: any[]) => { readonly [row]: any }
export type RowOf<Instance> = Instance extends { readonly [row]: infer R } ? R : never
type KeysOf<Instance> = Instance extends { readonly [keys]: infer S } ? S : never
/** The values that `create` of the model takes. */
export type CreateOf<Instance> = Instance extends { readonly [creatable]: infer V } ? V : never

/** A model class with what only the framework uses. */
export interface ModelDefinition {
  new (token: typeof FROM_DATABASE): { readonly [row]: any } & Record<string, unknown>
  readonly table: string
  readonly columns: Columns
  create(values: object): Promise<object>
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
            ? Flat<
                { [K in keyof V]: Json<K extends keyof T ? T[K] : V[K]> } & JsonOfLoaded<T> &
                  JsonOfAggregates<T> &
                  JsonOfJoin<T>
              >
            : T extends object
              ? { [K in keyof T]: Json<T[K]> }
              : never
type JsonOfLoaded<T> = {
  [K in keyof T as T[K] extends { readonly [loaded]: any } ? K : never]: T[K] extends { readonly [loaded]: infer V }
    ? Json<V>
    : never
}
type JsonOfJoin<T> = { [K in keyof SentJoin<T>]: Json<SentJoin<T>[K]> }
type JsonOfAggregates<T> = T extends { readonly [aggregates]: infer A } ? { [K in keyof A]: Json<A[K]> } : {}

class Model<C extends Columns> {
  declare readonly [row]: Row<C>
  declare readonly [visible]: Visible<C>
  declare readonly [creatable]: Create<C>
  declare readonly [sums]: Sums<C>
  declare readonly [extremes]: Extremes<C>
  declare readonly [keys]: Keys<C>

  constructor(token: typeof FROM_DATABASE) {
    if (token === FROM_DATABASE) return
    const { name } = new.target
    throw new TypeError(`new ${name}() is not possible, because a model is a row. Use ${name}.create({...}).`)
  }

  async update(values: Partial<Omit<Row<C>, 'id'>>): Promise<this> {
    const model = modelOf(this)
    // The type refuses an `id` only in an object that is written in the call.
    if ((values as { id?: unknown }).id !== undefined) throw new Error(`${model.name}.id cannot be changed by update.`)

    const present = this as unknown as Record<string, unknown>
    const changes = Object.entries(values).filter(([name, value]) => value !== undefined && value !== present[name])
    const changed = changes.map(([name]) => name)
    for (const [name, { typeKey }] of loadedMorphs(this)) {
      if (!changed.includes(typeKey)) continue
      throw new Error(
        `${model.name}.${typeKey} cannot change while ${name} is loaded. Read the model again without it.`,
      )
    }

    await whileChanging(this, changed, async () => {
      const stored = await updateRow(model, present.id, values)
      for (const [, { typeKey, key }] of loadedMorphs(this)) {
        if (stored[typeKey] === present[typeKey]) continue
        // Another request has given the row another kind of parent. The model keeps both columns of the loaded one,
        // because the new key belongs to another table.
        delete stored[typeKey]
        delete stored[key]
      }
      Object.assign(this, stored)
    })
    return this
  }

  /** Does nothing when the row is already gone. */
  async delete(): Promise<void> {
    const { id } = this as unknown as { id: number }
    await run(sql`delete from ${sql.id(modelOf(this).table)} where id = ${parameter(id)}`)
  }

  /** Throws for a relationship that is already loaded. When it fails, the model has nothing new. */
  async load<M extends Model<C>, N extends M>(
    this: M,
    refine: (query: Loader<M, Row<C>>) => Loads<N>,
  ): Promise<N> {
    await loadModels(modelOf(this), [this], refine, 'load')
    return this as unknown as N
  }

  /** Skips what is loaded, at each level. */
  async loadMissing<M extends Model<C>, N extends M>(
    this: M,
    refine: (query: Loader<M, Row<C>>) => Loads<N>,
  ): Promise<N> {
    await loadModels(modelOf(this), [this], refine, 'loadMissing')
    return this as unknown as N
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

  /** What the browser gets: the visible columns, also of the join row, the loaded relationships and the aggregates. */
  toJSON(): unknown {
    const model = modelOf(this)
    const { aggregates, join } = sentWith(this)
    const sent = Object.entries(this).flatMap(([name, value]): [string, unknown][] => {
      if (value instanceof Relation || value instanceof MorphTo) {
        return [[name, (value as unknown as { value: unknown }).value]]
      }
      if (name === 'join' && join !== undefined) {
        return join.length === 0 ? [] : [[name, Object.fromEntries(join.map((column) => [column, value[column]]))]]
      }
      const isVisible = Object.hasOwn(model.columns, name) && !isHidden(model, name)
      return isVisible || aggregates.has(name) ? [[name, value]] : []
    })
    return Object.fromEntries(sent)
  }

  belongsTo<Related extends ModelClass, K extends keyof Keys<C> & string>(
    related: Related,
    ownKey: K,
    options?: { relatedKey: KeysLike<KeysOf<InstanceType<Related>>, Keys<C>[K]> },
  ): Relation<
    null extends Row<C>[K & keyof C] ? InstanceType<Related> | null : InstanceType<Related>,
    InstanceType<Related>,
    RowOf<InstanceType<Related>>,
    false,
    null extends Row<C>[K & keyof C] ? false : true
  > {
    return new Relation(this, {
      owner: modelOf(this),
      related: related as unknown as ModelDefinition,
      ownKey,
      relatedKey: (options?.relatedKey as string | undefined) ?? 'id',
      fixed: {},
      steps: [],
      isList: false,
      isRequired: true,
    })
  }

  // The options have an overload of their own. As a parameter that can be missing, they could name fixed values only in
  // the type, and `create` would then leave these columns out.
  hasOne<Related extends ModelClass, K extends keyof KeysOf<InstanceType<Related>> & string>(
    related: Related,
    relatedKey: K,
  ): Writable<
    InstanceType<Related> | null,
    InstanceType<Related>,
    RowOf<InstanceType<Related>>,
    Missing<CreateOf<InstanceType<Related>>, K>
  >
  hasOne<
    Related extends ModelClass,
    K extends keyof KeysOf<InstanceType<Related>> & string,
    const O extends OwnedOptions<C, InstanceType<Related>, K>,
  >(
    related: Related,
    relatedKey: K,
    options: O & CheckFixed<O, RowOf<InstanceType<Related>>, K>,
  ): Writable<
    InstanceType<Related> | null,
    InstanceType<Related>,
    RowOf<InstanceType<Related>>,
    Missing<CreateOf<InstanceType<Related>>, K | keyof FixedIn<O>>
  >
  hasOne(related: ModelClass, relatedKey: string, options?: AnyOwnedOptions): Writable<any, any, any, any> {
    // Without an order, the row with the lowest `id` is the one.
    const withoutOrder = () => {}
    const rows = ownedRows(this, related, relatedKey, options)
    return new Writable(this, derive(rows, { kind: 'one', order: withoutOrder }, false))
  }

  hasMany<Related extends ModelClass, K extends keyof KeysOf<InstanceType<Related>> & string>(
    related: Related,
    relatedKey: K,
  ): Writable<
    InstanceType<Related>[],
    InstanceType<Related>,
    RowOf<InstanceType<Related>>,
    Missing<CreateOf<InstanceType<Related>>, K>
  >
  hasMany<
    Related extends ModelClass,
    K extends keyof KeysOf<InstanceType<Related>> & string,
    const O extends OwnedOptions<C, InstanceType<Related>, K>,
  >(
    related: Related,
    relatedKey: K,
    options: O & CheckFixed<O, RowOf<InstanceType<Related>>, K>,
  ): Writable<
    InstanceType<Related>[],
    InstanceType<Related>,
    RowOf<InstanceType<Related>>,
    Missing<CreateOf<InstanceType<Related>>, K | keyof FixedIn<O>>
  >
  hasMany(related: ModelClass, relatedKey: string, options?: AnyOwnedOptions): Writable<any, any, any, any> {
    return new Writable(this, ownedRows(this, related, relatedKey, options))
  }

  /** `ownKey` and `relatedKey` are the columns of the join table with the `id` of this model and of the related one. */
  belongsToMany<
    Related extends ModelClass,
    J extends Columns,
    Own extends NumberKeys<J> & string,
    Key extends Exclude<NumberKeys<J>, Own> & string,
  >(
    related: Related,
    table: JoinTable<J>,
    ownKey: Own,
    relatedKey: Key,
  ): ManyToMany<
    Joined<InstanceType<Related>, J, Own | Key>,
    InstanceType<Related>,
    JoinedColumns<RowOf<InstanceType<Related>>, J>,
    CreateOf<InstanceType<Related>>,
    JoinItem<InstanceType<Related>, J, Own, Key, {}>,
    JoinOf<J, Own | Key>,
    JoinArgument<J, Own | Key>
  >
  belongsToMany<
    Related extends ModelClass,
    J extends Columns,
    Own extends NumberKeys<J> & string,
    Key extends Exclude<NumberKeys<J>, Own> & string,
    const O extends { where?: Partial<Row<J>> },
  >(
    related: Related,
    table: JoinTable<J>,
    ownKey: Own,
    relatedKey: Key,
    /** Every link has the values of `where`, and each write touches only such links. */
    options: O & CheckFixed<O, Row<J>, Own | Key>,
  ): ManyToMany<
    Joined<InstanceType<Related>, J, Own | Key | keyof FixedIn<O>>,
    InstanceType<Related>,
    JoinedColumns<RowOf<InstanceType<Related>>, J>,
    CreateOf<InstanceType<Related>>,
    JoinItem<InstanceType<Related>, J, Own, Key, FixedIn<O>>,
    JoinOf<J, Own | Key | keyof FixedIn<O>>,
    JoinArgument<J, Own | Key | keyof FixedIn<O>>
  >
  belongsToMany(
    related: ModelClass,
    table: JoinTable<Columns>,
    ownKey: string,
    relatedKey: string,
    { where = {} }: { where?: object } = {},
  ): ManyToMany<any, any, any, any, any, any, any> {
    return new ManyToMany(this, {
      owner: modelOf(this),
      related: related as unknown as ModelDefinition,
      ownKey: 'id',
      relatedKey: ownKey,
      fixed: where as Record<string, unknown>,
      join: { table, relatedKey },
      steps: [],
      isList: true,
      isRequired: false,
    })
  }

  /** `typeKey` is the column with the name of the kind, and `key` the one with the `id` of the related model. */
  morphTo<TK extends KindColumns<C> & string, Kinds extends { [K in Row<C>[TK] & string]: ModelClass }>(
    typeKey: TK,
    key: NumberKeys<C> & string,
    kinds: Kinds & Known<Kinds, Row<C>[TK]>,
  ): MorphTo<TK, Kinds, Extract<Row<C>[TK], null>> {
    return new MorphTo(this, {
      owner: modelOf(this),
      typeKey,
      key,
      kinds: kinds as unknown as Record<string, ModelDefinition>,
    })
  }
}

export function isModel(value: object): boolean {
  return value instanceof Model
}

/** The options of a relationship whose related rows hold the key of their owner. */
type OwnedOptions<C, Related, K extends keyof KeysOf<Related>> = {
  ownKey?: KeysLike<Keys<C>, KeysOf<Related>[K]>
  /** Every related row has these values, and `create` writes them. */
  where?: Partial<RowOf<Related>>
}
interface AnyOwnedOptions {
  ownKey?: string
  where?: object
}

function ownedRows(
  owner: object,
  related: ModelClass,
  relatedKey: string,
  { ownKey = 'id', where = {} }: AnyOwnedOptions = {},
): Declaration {
  return {
    owner: modelOf(owner),
    related: related as unknown as ModelDefinition,
    ownKey,
    relatedKey,
    fixed: where as Record<string, unknown>,
    steps: [],
    isList: true,
    isRequired: false,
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
  /** Throws for a relationship that is already loaded. When it fails, no model has anything new. */
  load<T extends ModelClass, M extends InstanceType<T>, N extends M>(
    this: T,
    models: readonly M[],
    refine: (query: Loader<M, Row<C>>) => Loads<N>,
  ): Promise<N[]>
  /** Skips what is loaded, at each level. */
  loadMissing<T extends ModelClass, M extends InstanceType<T>, N extends M>(
    this: T,
    models: readonly M[],
    refine: (query: Loader<M, Row<C>>) => Loads<N>,
  ): Promise<N[]>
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

    static async load(models: readonly object[], refine: (query: any) => unknown) {
      await loadModels(this as unknown as ModelDefinition, models, refine, 'load')
      return [...models]
    }

    static async loadMissing(models: readonly object[], refine: (query: any) => unknown) {
      await loadModels(this as unknown as ModelDefinition, models, refine, 'loadMissing')
      return [...models]
    }
  } as unknown as ModelStatics<C>
}

function modelOf(instance: object): ModelDefinition {
  return instance.constructor as unknown as ModelDefinition
}

/** Gives the whole row as it is after the update. */
async function updateRow(model: ModelDefinition, id: unknown, values: object): Promise<Record<string, unknown>> {
  const changes = [...storedValues(model, values, ['updatedAt'])]
  const assignments = changes.map(([name, value]) => sql`${sql.id(name)} = ${parameter(value)}`)
  // Without a change, the statement still finds out whether the row exists.
  if (assignments.length === 0) assignments.push(sql`id = id`)

  const [updated] = await run(sql`
    update ${sql.id(model.table)} set ${sql.join(assignments)}
    where id = ${parameter(id)} returning ${columnList(model)}
  `)
  if (updated === undefined) throw new Error(`${model.name} ${id} cannot be updated, because its row is gone.`)
  return readRow(model, updated)
}

/** The query only collects what to load. It never runs. */
async function loadModels(
  model: ModelDefinition,
  models: readonly object[],
  refine: (query: any) => unknown,
  method: 'load' | 'loadMissing',
): Promise<void> {
  // `new Query` outside a scope would name `query()` in its error.
  currentScope(`${model.name}.${method}()`)
  const query = new Query(model)
  if (refine(query) !== query) throw new Error(`The callback of ${method} must return the query that it gets.`)
  await loadInto(models, query, method === 'load' ? 'all' : 'missing')
}

/** The names and values for the database. `undefined` counts as left out, and a timestamp then gets the time. */
export function storedValues(model: Described, values: object, timestamps: string[]): Map<string, unknown> {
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
