import type { ModelClass, ModelDefinition } from './model.ts'
import { Query } from './query.ts'

declare const relatedRow: unique symbol
export declare const loaded: unique symbol

export type Loaded<X> =
  X extends Relation<infer T, any> ? X & { readonly value: T; readonly [loaded]: T } : never

export type RelationNames<M> = { [K in keyof M]: M[K] extends Relation<any, any> ? K : never }[keyof M]

type NoDuplicateUnion<T, U = T> = [T] extends [never]
  ? false
  : T extends unknown
    ? [U] extends [T]
      ? false
      : true
    : never
type IsUnion<T> = true extends NoDuplicateUnion<T> ? true : false

/** Refuses a list whose names the compiler does not know exactly, because the result would promise all of them. */
export type Exact<K extends readonly unknown[]> = number extends K['length']
  ? never
  : true extends IsUnion<K> | IsUnion<K['length']>
    ? never
    : { [I in keyof K]: IsUnion<K[I]> extends true ? never : K[I] }

type StoredModel = Record<string, unknown>

export interface Link {
  readonly kind: 'belongsTo' | 'hasOne' | 'hasMany'
  readonly related: ModelClass
  readonly ownKey: string
  readonly relatedKey: string
}

export class Relation<T, R> {
  declare readonly [relatedRow]: R
  readonly #owner: StoredModel
  readonly #link: Link

  static {
    // Not a member of the class, because only the type of a loaded relationship has it.
    Object.defineProperty(this.prototype, 'value', {
      get(this: Relation<unknown, unknown>) {
        throw this.#notLoaded()
      },
    })
  }

  constructor(owner: object, link: Link) {
    this.#owner = owner as StoredModel
    this.#link = link
  }

  /** Always runs a query, also when the relationship is loaded. */
  async get(): Promise<T> {
    return this.#pick(await this.#rowsFor([this.#owner]))
  }

  /** Reads the getter without a row, so a getter that is not a relationship can fail on the missing columns. */
  static linkOf(model: ModelDefinition, name: string): Link {
    let relation: unknown
    try {
      relation = Object.create(model.prototype)[name]
    } catch (error) {
      throw new Error(
        `The getter "${name}" of ${model.name} failed without a row, so it cannot be used as a relationship.`,
        { cause: error },
      )
    }
    if (!(relation instanceof Relation)) throw new Error(`${model.name} has no relationship "${name}".`)
    return relation.#link
  }

  /** Runs one query for all models. The loaded relationship then hides the getter. */
  static async load(models: StoredModel[], name: string): Promise<void> {
    const relations = models.map((model) => model[name] as Relation<unknown, unknown>)
    const [first] = relations
    if (first === undefined) return

    const rows = await first.#rowsFor(models)
    for (const relation of relations) {
      Object.defineProperty(relation, 'value', { value: relation.#pick(rows), enumerable: true })
      Object.defineProperty(relation.#owner, name, { value: relation, enumerable: true })
    }
  }

  async #rowsFor(owners: StoredModel[]): Promise<Map<unknown, StoredModel[]>> {
    const { related, ownKey, relatedKey } = this.#link
    const keys = new Set(owners.map((owner) => owner[ownKey]))
    keys.delete(null)
    if (keys.size === 0) return new Map()

    // ponytail: a hasOne reads every matching row to keep the first one. Use `distinct on` when there are many.
    const query = new Query<StoredModel, StoredModel>(related).where(relatedKey, 'in', [...keys] as {}[])
    return Map.groupBy(await query.orderBy('id').get(), (row) => row[relatedKey])
  }

  /** Uses the key that the owner has now, because an update can have changed it. */
  #pick(rowsByKey: Map<unknown, StoredModel[]>): T {
    const { kind, related, ownKey } = this.#link
    const key = this.#owner[ownKey]
    const rows = rowsByKey.get(key) ?? []
    if (kind === 'hasMany') return rows as T

    const [row = null] = rows
    if (kind === 'belongsTo' && key !== null && row === null) {
      const { constructor, id } = this.#owner
      throw new Error(`${constructor.name} ${id} has the ${ownKey} ${key}, but no ${related.name} has this id.`)
    }
    return row as T
  }

  #notLoaded(): Error {
    const { kind, related, ownKey, relatedKey } = this.#link
    const foreignKey = kind === 'belongsTo' ? ownKey : relatedKey
    return new Error(
      `This ${this.#owner.constructor.name} was read without its relationship to ${related.name} (${foreignKey}). ` +
        'Add it to with(...), or read it with .get().',
    )
  }
}
