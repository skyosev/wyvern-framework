import { Links } from './join-writes.ts'
import type { Changes } from './join-writes.ts'
import { readOne } from './loading.ts'
import type { extremes, ModelDefinition, RowOf, sums } from './model.ts'
import { MorphTo, morphPartsOf } from './morph-to.ts'
import type { Morph } from './morph-to.ts'
import { Query } from './query.ts'
import type { Conditions, Loader, Loads } from './query.ts'
import { checkDeclaration, derive, targetOf } from './related-rows.ts'
import type { Declaration, Order } from './related-rows.ts'

// Exist only as types. They stand in exported interfaces and classes, so that a package can publish loaded models.
export declare const relation: unique symbol
export declare const morph: unique symbol
export declare const loaded: unique symbol
export declare const element: unique symbol
export declare const chosen: unique symbol
export declare const aggregates: unique symbol

type AnyRelation = { readonly [relation]: { result: any; model: any; row: any; joined: any; always: any } }
type AnyMorph = { readonly [morph]: { typeKey: any; kinds: any; empty: any } }

export type RelationNames<M> = { [K in keyof M]: M[K] extends AnyRelation ? K : never }[keyof M]
/** Relationships whose related model is one of several kinds. */
export type MorphNames<M> = { [K in keyof M]: M[K] extends AnyMorph ? K : never }[keyof M]
export type AnyNames<M> = { [K in keyof M]: M[K] extends AnyRelation | AnyMorph ? K : never }[keyof M]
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

export type LoadedNames<M, N extends keyof M> = ([Extract<N, RelationNames<M>>] extends [never]
  ? unknown
  : { [P in Extract<N, RelationNames<M>>]: LoadedAs<M[P], RelatedOf<M[P]>> }) &
  ([Extract<N, MorphNames<M>>] extends [never] ? unknown : LoadedMorphs<M, Extract<N, MorphNames<M>>>)

export type InstanceOf<C> = C extends abstract new (...args: any[]) => infer I ? I : never

/** One member for each kind, so that the type column tells which model it is. `N` has the callbacks of the kinds. */
export type LoadedMorph<M, K extends keyof M, N = {}> = M[K] extends {
  readonly [morph]: { typeKey: infer TK extends PropertyKey; kinds: infer Kinds; empty: infer Empty }
}
  ?
      | {
          [P in keyof Kinds]: { [Q in TK]: P } & { [Q in K]: M[K] & LoadedValue<KindModel<Kinds, P, N> | null> }
        }[keyof Kinds]
      | (Empty extends null ? { [Q in TK]: null } & { [Q in K]: M[K] & LoadedValue<null> } : never)
  : never

/** Joins one union for each name with `&`, because two type columns say nothing about each other. */
type LoadedMorphs<M, K extends keyof M> = (
  K extends unknown ? (_: { each: LoadedMorph<M, K> }) => void : never
) extends (_: infer I) => void
  ? I['each' & keyof I]
  : never

/** The model of the kind `P`, with what its callback loaded. */
type KindModel<Kinds, P extends keyof Kinds, N> = P extends keyof N
  ? N[P] extends (...args: any[]) => Loads<infer Loaded>
    ? Loaded
    : InstanceOf<Kinds[P]>
  : InstanceOf<Kinds[P]>

/** The callbacks that load more for each kind. */
export type KindQueries<X> = X extends { readonly [morph]: { kinds: infer Kinds } }
  ? {
      [P in keyof Kinds]?: (
        query: Loader<InstanceOf<Kinds[P]>, RowOf<InstanceOf<Kinds[P]>>>,
      ) => Loads<InstanceOf<Kinds[P]>>
    }
  : never

/** Refuses a name that `Valid` does not have. */
export type Known<W, Valid> = { [K in keyof W]: K extends Valid ? W[K] : never }

/** The properties that a query computed from related rows. */
export interface Counted<A> {
  readonly [aggregates]: A
}
export type Aggregate<N extends string, V> = { readonly [K in N]: V } & Counted<{ [K in N]: V }>
export type AggregatesOf<M> = M extends { readonly [aggregates]: infer A } ? A : {}
/** The columns of the model that have a sum, with its type. */
export type SumsOf<M> = M extends { readonly [sums]: infer S } ? S : never
/** The columns of the model that have a smallest and a largest value, with its type. */
export type ExtremesOf<M> = M extends { readonly [extremes]: infer S } ? S : never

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

/** A condition can leave no row, so a single model can then be missing. */
type Filtered<T> = T extends readonly any[] ? T : T | null

/** A relationship without join rows, which have no place in the result of `through`. */
type PlainRelation = { readonly [relation]: { result: any; model: any; row: any; joined: false; always: any } }
type Through<T, Next> = Next extends { readonly [relation]: { result: infer T2; model: infer M2; row: infer R2 } }
  ? Relation<T extends readonly any[] ? M2[] : T2 extends readonly any[] ? M2[] : M2 | null, M2, R2>
  : never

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
    return new Query<M, R>(this.#declaration, this.#owner)
  }

  /** Only the related rows that match the conditions. */
  filtered(refine: (query: Conditions<M, R>) => unknown): Relation<Filtered<T>, M, R, J> {
    return new Relation(this.#owner, derive(this.#declaration, { kind: 'filtered', refine }))
  }

  /** The first of the related rows, in the order that `order` gives. */
  one(order: (query: Order<R>) => unknown): Relation<M | null, M, R, J> {
    return new Relation(this.#owner, derive(this.#declaration, { kind: 'one', order }, false))
  }

  /** The related rows of the related rows. */
  through<X extends PlainRelation>(this: PlainRelation, next: (model: M) => X): Through<T, X> {
    const { owner, declaration } = partsOf(this as Relation<any, any, any>)
    const { declaration: step } = partsThrough(targetOf(declaration).model, next)
    if (step === undefined) {
      throw new WrongRelationship('through cannot take a relationship with several kinds of models.')
    }
    if (declaration.join !== undefined || step.join !== undefined) {
      throw new WrongRelationship('through cannot take a relationship with join rows.')
    }
    const isList = declaration.isList || step.isList
    return new Relation(owner, derive(declaration, { kind: 'through', next: step }, isList)) as Through<T, X>
  }
}

/** `V` is the type of the values that a new related row still needs. */
export class Writable<T, M, R, V> extends Relation<T, M, R> {
  /** Creates a related row with the key of this model and the fixed values. */
  async create(values: V): Promise<M> {
    const { owner, declaration } = partsOf(this)
    checkDeclaration(declaration)
    const { related, ownKey, relatedKey, fixed } = declaration
    const given = values as StoredModel
    refuseSetValues(declaration, 'create', given)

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

/**
 * `M` is a related model with its join row, and `P` one without it. `V` is what a new related model needs, `I` what
 * names one link, `J` the values of a join row, and `New` the argument of `create` for the join row.
 */
export class ManyToMany<M, P, R, V, I, J, New extends unknown[]> extends Relation<M[], M, R, true> {
  /** Creates a related model and its link. */
  async create(values: V, ...[join]: New): Promise<M> {
    return (await new Links(partsOf(this)).create(values as object, join as StoredModel | undefined)) as M
  }

  /** Adds links. Fails when one of them exists. */
  async attach(items: I | readonly I[]): Promise<void> {
    await new Links(partsOf(this)).attach(items)
  }

  /** Adds the missing links, and writes the given columns to the others. */
  async attachMissing(items: I | readonly I[]): Promise<Changes> {
    return new Links(partsOf(this)).attachMissing(items)
  }

  /** Removes links, and gives their number. The related models stay. */
  async detach(items: number | P | readonly (number | P)[]): Promise<number> {
    return new Links(partsOf(this)).detach(items)
  }

  /** Like `attachMissing`, and removes all other links. */
  async sync(items: readonly I[]): Promise<Changes> {
    return new Links(partsOf(this)).sync(items)
  }

  /** Removes the links that exist, and adds the others. */
  async toggle(items: readonly I[]): Promise<Changes> {
    return new Links(partsOf(this)).toggle(items)
  }

  /** Changes one join row. Gives `false` when there is no such link. */
  async updateJoin(item: number | P, values: Partial<J>): Promise<boolean> {
    return new Links(partsOf(this)).updateJoin(item, values as StoredModel)
  }
}

/** The types refuse these names too, but only in an object that is written in the call. */
export function refuseSetValues(
  { related, relatedKey, fixed }: Declaration,
  method: string,
  values: StoredModel,
  alsoSet: readonly string[] = [],
): void {
  const refused = [relatedKey, ...Object.keys(fixed), ...alsoSet].find((name) => values[name] !== undefined)
  if (refused === undefined) return
  throw new Error(`The relationship to ${related.name} sets ${refused} itself, so ${method} cannot take it.`)
}

/** A relationship leads to one model, or to one of several kinds. */
type Parts = { declaration: Declaration; morph?: undefined } | { declaration?: undefined; morph: Morph }

/** `refine` is what the caller got to narrow the relationship or to load more: a callback, or one for each kind. */
export function declarationOf(model: ModelDefinition, name: string, refine?: unknown): Parts {
  const missing = `${model.name} has no relationship "${name}".`
  // From the prototype, because the name of a column is not the name of a getter.
  const readGetter = (blank: StoredModel) => Reflect.get(model.prototype, name, blank)
  const parts = partsFrom(model, readGetter, `The getter "${name}"`, missing)
  if (refine === undefined) return parts
  if (parts.morph === undefined) checkCallback(model, name, refine)
  else checkCallbacks(model, name, refine)
  return parts
}

function checkCallback(model: ModelDefinition, name: string, refine: unknown): void {
  if (refine === undefined || typeof refine === 'function') return
  throw new TypeError(`${model.name}.${name} has one kind of model, so it takes one callback.`)
}

function checkCallbacks(model: ModelDefinition, name: string, refine: unknown): void {
  const isObject = typeof refine === 'object' && refine !== null
  if (isObject && Object.values(refine).every((each) => each === undefined || typeof each === 'function')) return
  throw new TypeError(
    `${model.name}.${name} has several kinds of models, so it takes an object with a callback for each kind.`,
  )
}

/** For a `method` whose result makes sense only for one related model. */
export function singleDeclarationOf(
  model: ModelDefinition,
  name: string,
  method: string,
  refine?: unknown,
): Declaration {
  const { declaration } = declarationOf(model, name)
  if (declaration === undefined) {
    throw new Error(`${model.name}.${name} has several kinds of models, so ${method} cannot take it.`)
  }
  checkCallback(model, name, refine)
  return declaration
}

function partsThrough(model: ModelDefinition, next: (model: any) => unknown): Parts {
  const missing = `The callback of through gives no relationship of ${model.name}.`
  return partsFrom(model, next, 'The callback of through', missing)
}

/** Tells an error of the framework from one that the code of a getter throws. */
class WrongRelationship extends Error {}

/**
 * A model without a row. A getter that reads a column would give one relationship for the rows of all models, so it
 * fails, also when a callback of the getter reads the column later.
 */
function blankOf(model: ModelDefinition, reader: string): StoredModel {
  const blank: StoredModel = Object.create(model.prototype)
  for (const name of Object.keys(model.columns)) {
    Object.defineProperty(blank, name, {
      get() {
        throw new WrongRelationship(
          `${reader} of ${model.name} reads the column "${name}", which has no value without a row, ` +
            'so it cannot be used as a relationship.',
        )
      },
    })
  }
  return blank
}

/** Reads the relationship without a row, because one query reads the related rows of many models. */
function partsFrom(
  model: ModelDefinition,
  read: (blank: StoredModel) => unknown,
  reader: string,
  missing: string,
): Parts {
  const blank = blankOf(model, reader)
  let found: unknown
  try {
    found = read(blank)
  } catch (error) {
    // The error already names what is wrong: a column, or a `through` in the getter.
    if (error instanceof WrongRelationship) throw error
    throw new WrongRelationship(
      `${reader} of ${model.name} failed without a row, so it cannot be used as a relationship.`,
      { cause: error },
    )
  }
  if (!(found instanceof Relation || found instanceof MorphTo)) throw new WrongRelationship(missing)

  const { owner, ...parts } = found instanceof MorphTo ? morphPartsOf(found) : partsOf(found)
  // The keys of a relationship of another model belong to other rows.
  if (owner !== blank) {
    throw new WrongRelationship(`${reader} of ${model.name} must start from the model that it gets.`)
  }
  return parts
}

function notLoaded(declaration: Declaration): Error {
  const { owner } = declaration
  return new Error(
    `This ${owner.name} was read without its relationship to ${targetOf(declaration).model.name}` +
      `${foreignKeyOf(declaration)}. Add it to with(...), or read it with .get().`,
  )
}

/** Tells two relationships to one model apart. */
function foreignKeyOf({ ownKey, relatedKey, join, steps }: Declaration): string {
  // The key leads to a table between, and not to the model that the message names.
  if (steps.some(({ kind }) => kind === 'through')) return ''
  if (join !== undefined) return ` (${join.table.name}.${relatedKey})`
  return ` (${ownKey === 'id' ? relatedKey : ownKey})`
}
