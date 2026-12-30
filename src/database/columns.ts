import { sql } from 'kysely'
import type { ModelDefinition } from './model.ts'

export interface Flags {
  /** `create` accepts a model without this column. */
  optional: boolean
  hidden: boolean
}

/** Neither function gets `null`, which every column stores as `null`. */
interface Format<T> {
  write(value: T, name: string): unknown
  read(value: unknown, name: string): T
}

const definition: unique symbol = Symbol('definition')

export interface Column<T, F extends Flags> {
  readonly [definition]: { readonly format: Format<T>; readonly isHidden: boolean }
  nullable(): Column<T | null, { optional: true; hidden: F['hidden'] }>
  default(): Column<T, { optional: true; hidden: F['hidden'] }>
  /** The column can be read on the server, and is left out of JSON. */
  hidden(): Column<T, { optional: F['optional']; hidden: true }>
}

export type Columns = Record<string, Column<any, any>>

type Plain = { optional: false; hidden: false }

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

export function id(): Column<number, { optional: true; hidden: false }> {
  return column(wholeNumber)
}

export function string(): Column<string, Plain> {
  return column(unchanged)
}

export function integer(): Column<number, Plain> {
  return column(wholeNumber)
}

export function decimal(): Column<string, Plain> {
  return column(unchanged)
}

export function boolean(): Column<boolean, Plain> {
  return column(unchanged)
}

export function timestamp(): Column<Date, Plain> {
  return column(moment)
}

export function json<T = unknown>(): Column<NoInfer<T>, Plain> {
  return column(asJson)
}

function column<T, F extends Flags>(format: Format<T>, isHidden = false): Column<T, F> {
  return {
    [definition]: { format, isHidden },
    nullable: () => column(format, isHidden),
    default: () => column(format, isHidden),
    hidden: () => column(format, true),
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

function columnOf(model: ModelDefinition, name: string) {
  const column = Object.hasOwn(model.columns, name) ? model.columns[name] : undefined
  if (column === undefined) throw new Error(`${model.name} has no column "${name}".`)
  return column[definition]
}

export function isHidden(model: ModelDefinition, name: string): boolean {
  return columnOf(model, name).isHidden
}

/** The name of the column in the database. */
export function columnName(model: ModelDefinition, name: string): string {
  columnOf(model, name)
  return snakeCase(name)
}

/** The columns for `select` and `returning`. The type is `unknown`, so that no declaration shows Kysely. */
export function columnList(model: ModelDefinition): unknown {
  return sql.join(Object.keys(model.columns).map((name) => sql.id(snakeCase(name))))
}

function snakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (capital) => `_${capital.toLowerCase()}`)
}

export function writeValue(model: ModelDefinition, name: string, value: unknown): unknown {
  const { format } = columnOf(model, name)
  return value === null ? null : format.write(value, `${model.name}.${name}`)
}

export function readRow(model: ModelDefinition, row: Record<string, unknown>): Record<string, unknown> {
  const values = Object.keys(model.columns).map((name) => {
    const value = row[snakeCase(name)]
    return [name, value === null ? null : columnOf(model, name).format.read(value, `${model.name}.${name}`)]
  })
  return Object.fromEntries(values)
}

export function modelFrom(model: ModelDefinition, row: Record<string, unknown>): Record<string, unknown> {
  return Object.assign(new model(FROM_DATABASE), readRow(model, row))
}
