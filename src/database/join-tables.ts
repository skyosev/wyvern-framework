import type { Columns } from './columns.ts'

// Exists only as a type. It stands in an exported interface, so that a package can publish models with join rows.
declare const joined: unique symbol

export interface JoinTable<C extends Columns> {
  readonly name: string
  readonly columns: C
}

/** A table that links the rows of two models. Both use it in `belongsToMany`. */
export function joinTable<const C extends Columns>(name: string, columns: C): JoinTable<C> {
  return { name, columns }
}

/** What a related model has beside its own columns. `J` is the join row on the server, and `V` its visible part. */
export interface JoinRow<J, V> {
  readonly join: J
  readonly [joined]: V
}

/** What JSON gets of the join row: nothing when no column of it is visible. */
export type SentJoin<T> = T extends { readonly [joined]: infer V }
  ? [keyof V] extends [never]
    ? {}
    : { join: V }
  : {}
