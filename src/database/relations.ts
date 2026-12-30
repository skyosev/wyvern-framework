import { readOne } from './loading.ts'
import type { ModelDefinition } from './model.ts'
import { Query } from './query.ts'
import { checkKeys } from './related-rows.ts'
import type { Declaration } from './related-rows.ts'

// Exist only as types. They stand in exported interfaces and classes, so that a package can publish loaded models.
export declare const relation: unique symbol
export declare const loaded: unique symbol
export declare const element: unique symbol
export declare const chosen: unique symbol

type AnyRelation = { readonly [relation]: { result: any; model: any; row: any; joined: any; always: any } }

export type RelationNames<M> = { [K in keyof M]: M[K] extends AnyRelation ? K : never }[keyof M]
/** Relationships that always have a model. A condition would make their type wrong, so their callback only loads. */
export type AlwaysNames<M> = {
  [K in keyof M]: M[K] extends { readonly [relation]: { always: true } } ? K : never
}[keyof M]
export type FilterableNames<M> = {
  [K in keyof M]: M[K] extends { readonly [relation]: { always: false } } ? K : never
}[keyof M]

export type RelatedOf<X> = X extends { readonly [relation]: { model: infer M } } ? M : never
export type RelatedRow<X> = X extends { readonly [relation]: { row: infer R } } ? R : never

export interface LoadedValue<V> {
  readonly value: V
  readonly [loaded]: V
}

/** `value` comes from the element, so that loading more below a loaded list gives one list of both. */
export interface LoadedList<N> {
  readonly [element]: N
  readonly value: this[typeof element][]
  readonly [loaded]: this[typeof element][]
}

/** `X` is the relationship, and `N` the related model with what was loaded into it. */
export type LoadedAs<X, N> = X extends { readonly [relation]: { result: infer T } }
  ? X & (T extends readonly any[] ? LoadedList<N> : LoadedValue<null extends T ? N | null : N>)
  : never

export type LoadedNames<M, N extends keyof M> = [Extract<N, RelationNames<M>>] extends [never]
  ? unknown
  : { [P in Extract<N, RelationNames<M>>]: LoadedAs<M[P], RelatedOf<M[P]>> }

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

/** No value has this type. The compiler shows its name for a name that is wrong, or that it does not know exactly. */
export interface OneExactNameOf<Valid> {
  readonly [chosen]: Valid
}

export type One<K> = IsUnion<K> extends true ? OneExactNameOf<K> : K

export type Names<K extends readonly unknown[], Valid> = number extends K['length']
  ? OneExactNameOf<Valid>[]
  : true extends IsUnion<K> | IsUnion<K['length']>
    ? OneExactNameOf<Valid>[]
    : {
        [I in keyof K]: K[I] extends Valid
          ? IsUnion<K[I]> extends true
            ? OneExactNameOf<Valid>
            : K[I]
          : OneExactNameOf<Valid>
      }

/** The columns that store a key like `V`: numbers with numbers, text with text. */
export type KeysLike<S, V> = { [K in keyof S]: S[K] extends V ? K : never }[keyof S]

/** Refuses a name that `R` does not have, one that the relationship sets itself, and a value that can be missing. */
type Fixed<W, R, Set> = {
  [K in keyof W]-?: K extends Exclude<keyof R, Set> ? (undefined extends W[K] ? never : W[K]) : never
}

/** The fixed values in the options of a declaration. */
export type FixedIn<O> = [O] extends [{ readonly where: infer W extends object }] ? W : {}

/** Refuses fixed values that can be missing as a whole, or that can have two shapes. */
export type CheckFixed<O, R, Set> = [O] extends [{ readonly where: infer W extends object }]
  ? { where: IsUnion<W> extends true ? never : Fixed<W, R, Set> }
  : 'where' extends (O extends unknown ? keyof O : never)
    ? { where: never }
    : unknown

type StoredModel = Record<string, unknown>

/** Not a method, because applications have relationships too. */
export let partsOf: (relation: Relation<any, any, any, any, any>) => {
  owner: StoredModel
  declaration: Declaration
}

/**
 * `T` is what `get` gives, `M` one related model, and `R` the columns that conditions can name. `J` tells whether the
 * models have join rows, and `A` whether there is always a model.
 */
export class Relation<T, M, R, J extends boolean = false, A extends boolean = false> {
  declare readonly [relation]: { result: T; model: M; row: R; joined: J; always: A }
  readonly #owner: StoredModel
  readonly #declaration: Declaration

  static {
    partsOf = (relation) => ({ owner: relation.#owner, declaration: relation.#declaration })
    // Not a member of the class, because only the type of a loaded relationship has it.
    Object.defineProperty(this.prototype, 'value', {
      get(this: Relation<unknown, unknown, unknown>) {
        throw notLoaded(this.#declaration)
      },
    })
  }

  constructor(owner: object, declaration: Declaration) {
    this.#owner = owner as StoredModel
    this.#declaration = declaration
  }

  /** Always runs a query, also when the relationship is loaded. */
  async get(): Promise<T> {
    return (await readOne(this.#owner, this.#declaration)) as T
  }

  /** A query that finds only the related rows of this model. */
  query(): Query<M, R> {
    return new Query<M, R>(this.#declaration.related, this.#declaration, this.#owner)
  }
}

/** `V` is the type of the values that a new related row still needs. */
export class Writable<T, M, R, V> extends Relation<T, M, R> {
  /** Creates a related row with the key of this model and the fixed values. */
  async create(values: V): Promise<M> {
    const { owner, declaration } = partsOf(this)
    checkKeys(declaration)
    const { related, ownKey, relatedKey, fixed } = declaration
    // The type refuses these names only in an object that is written in the call.
    const given = values as StoredModel
    const refused = [relatedKey, ...Object.keys(fixed)].find((name) => given[name] !== undefined)
    if (refused !== undefined) {
      throw new Error(`The relationship to ${related.name} sets ${refused} itself, so create cannot take it.`)
    }

    const key = owner[ownKey]
    if (key === null) {
      throw new Error(
        `${declaration.owner.name} ${owner.id} has no ${ownKey}, ` +
          `so nothing can be created through its relationship to ${related.name}.`,
      )
    }
    return (await related.create({ ...given, ...fixed, [relatedKey]: key })) as M
  }
}

/** Reads the getter without a row, so a getter that is not a relationship can fail on the missing columns. */
export function declarationOf(model: ModelDefinition, name: string): Declaration {
  let found: unknown
  try {
    found = Object.create(model.prototype)[name]
  } catch (error) {
    throw new Error(
      `The getter "${name}" of ${model.name} failed without a row, so it cannot be used as a relationship.`,
      { cause: error },
    )
  }
  if (!(found instanceof Relation)) throw new Error(`${model.name} has no relationship "${name}".`)
  return partsOf(found).declaration
}

function notLoaded({ owner, related, ownKey, relatedKey }: Declaration): Error {
  const column = ownKey === 'id' ? relatedKey : ownKey
  return new Error(
    `This ${owner.name} was read without its relationship to ${related.name} (${column}). ` +
      'Add it to with(...), or read it with .get().',
  )
}
