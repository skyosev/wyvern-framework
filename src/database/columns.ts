import { sql } from 'kysely'
import type { ModelDefinition } from './model.ts'

export interface Flags {
  /** `create` accepts a model without this column. */
  optional: boolean
  hidden: boolean
  kind: ColumnKind
}

export type ColumnKind = 'integer' | 'text' | 'decimal' | 'boolean' | 'json' | 'timestamp'

/** Neither function gets `null`, which every column stores as `null`. */
interface Format<T> {
  write(value: T, name: string): unknown
  read(value: unknown, name: string): T
}

interface Definition<T> {
  readonly kind: ColumnKind
  readonly format: Format<T>
  readonly isHidden: boolean
}

const definition: unique symbol = Symbol('definition')

export interface Column<T, F extends Flags> {
  readonly [definition]: Definition<T>
  nullable(): Column<T | null, { optional: true; hidden: F['hidden']; kind: F['kind'] }>
  default(): Column<T, { optional: true; hidden: F['hidden']; kind: F['kind'] }>
  /** The column can be read on the server, and is left out of JSON. */
  hidden(): Column<T, { optional: F['optional']; hidden: true; kind: F['kind'] }>
}

export type Columns = Record<string, Column<any, any>>

export type StoredModel = Record<string, unknown>

/** A model or a join table. */
export interface Described {
  readonly name: string
  readonly columns: Columns
}

type Plain<Kind extends ColumnKind> = { optional: false; hidden: false; kind: Kind }

/** Tells the framework from an application that calls the constructor of a model. */
export const FROM_DATABASE: unique symbol = Symbol('from database')

const wholeNumber: Format<number> = {
  write(value, name) {
    if (!Number.isSafeInteger(value)) throw notSafe(value, name)
    return value
  },
  read: readInteger,
}

const unchanged: Format<any> = { write: (value) => value, read: (value) => value }

const moment: Format<Date> = {
  write(value, name) {
    // `pg` reads `infinity` as a number, and a model that was read must be writable again.
    if (value instanceof Date && Number.isNaN(value.getTime())) {
      throw new RangeError(`${name} cannot be an invalid date.`)
    }
    return value
  },
  read: (value) => value as Date,
}

// `pg` would write an array as an array of Postgres.
const asJson: Format<any> = { write: (value) => JSON.stringify(value), read: (value) => value }

export function id(): Column<number, { optional: true; hidden: false; kind: 'integer' }> {
  return column('integer', wholeNumber)
}

/** `T` narrows the type to a list of texts, such as `string<'post' | 'video'>()`. Nothing checks it at run time. */
export function string<T extends string = string>(): Column<NoInfer<T>, Plain<'text'>> {
  return column('text', unchanged)
}

export function integer(): Column<number, Plain<'integer'>> {
  return column('integer', wholeNumber)
}

export function decimal(): Column<string, Plain<'decimal'>> {
  return column('decimal', unchanged)
}

export function boolean(): Column<boolean, Plain<'boolean'>> {
  return column('boolean', unchanged)
}

export function timestamp(): Column<Date, Plain<'timestamp'>> {
  return column('timestamp', moment)
}

export function json<T = unknown>(): Column<NoInfer<T>, Plain<'json'>> {
  return column('json', asJson)
}

function column<T, F extends Flags>(kind: ColumnKind, format: Format<T>, isHidden = false): Column<T, F> {
  return {
    [definition]: { kind, format, isHidden },
    nullable: () => column(kind, format, isHidden),
    default: () => column(kind, format, isHidden),
    hidden: () => column(kind, format, true),
  }
}

/** `pg` gives a `bigint` as a string. */
export function readInteger(value: unknown, name: string): number {
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw notSafe(value, name)
  return number
}

function notSafe(value: unknown, name: string): RangeError {
  return new RangeError(`${name} cannot be ${value}, because that is not a safe integer.`)
}

export function columnOf(model: Described, name: string): Definition<any> {
  const column = Object.hasOwn(model.columns, name) ? model.columns[name] : undefined
  if (column === undefined) throw new Error(`${model.name} has no column "${name}".`)
  return column[definition]
}

export function isHidden(model: Described, name: string): boolean {
  return columnOf(model, name).isHidden
}

/** The name of the column in the database. */
export function columnName(model: Described, name: string): string {
  columnOf(model, name)
  return snakeCase(name)
}

/** The columns for `select` and `returning`. The type is `unknown`, so that no declaration shows Kysely. */
export function columnList(model: Described): unknown {
  return sql.join(Object.keys(model.columns).map((name) => sql.id(snakeCase(name))))
}

/** Each row that is read needs the names of all its columns. Only declared names get here, so it stays small. */
const snakeCased = new Map<string, string>()

function snakeCase(name: string): string {
  const known = snakeCased.get(name)
  if (known !== undefined) return known
  const converted = name.replace(/[A-Z]/g, (capital) => `_${capital.toLowerCase()}`)
  snakeCased.set(name, converted)
  return converted
}

export function writeValue(model: Described, name: string, value: unknown): unknown {
  const { format } = columnOf(model, name)
  return value === null ? null : format.write(value, `${model.name}.${name}`)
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

export function readValue(model: Described, name: string, value: unknown): unknown {
  return value === null ? null : columnOf(model, name).format.read(value, `${model.name}.${name}`)
}

export function readRow(model: Described, row: Record<string, unknown>): Record<string, unknown> {
  const values = Object.keys(model.columns).map((name) => [name, readValue(model, name, row[snakeCase(name)])])
  return Object.fromEntries(values)
}

/** Whether the models already have a column, a getter or a method with the name. */
export function isTaken(model: ModelDefinition, name: string): boolean {
  return name in model.prototype || Object.hasOwn(model.columns, name)
}

export function modelFrom(model: ModelDefinition, row: Record<string, unknown>): StoredModel {
  return Object.assign(new model(FROM_DATABASE), readRow(model, row))
}
