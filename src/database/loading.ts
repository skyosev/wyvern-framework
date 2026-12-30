import { isHidden, readValue } from './columns.ts'
import { morphPartsOf } from './morph-to.ts'
import type { MorphTo } from './morph-to.ts'
import { aggregatesOf, isNarrowed, loadsOf, Query, readAggregates, readFor } from './query.ts'
import { joinColumnName, joinRowNames } from './related-rows.ts'
import type { Declaration } from './related-rows.ts'
import { partsOf } from './relations.ts'
import type { Relation } from './relations.ts'

type StoredModel = Record<string, unknown>

/** What one name in `with` asks for: one query, or one for each kind of related model. */
export type Load = { readonly hasCallback: boolean } & (
  | { readonly child: Query<any, any> }
  | { readonly kinds: Readonly<Record<string, Query<any, any>>> }
)

/** One result, held back until every query has succeeded. */
interface Assignment {
  check(): void
  apply(): void
}

/** What a call has read, and not yet put into the models. */
interface Plan {
  readonly assignments: Assignment[]
  /** The values of the relationships. */
  readonly values: Planned<unknown>
  /** The sources of the aggregates. */
  readonly sources: Planned<string>
  /** What the type columns held before the first query, for relationships with several kinds. */
  readonly types: Planned<unknown>
}

/** By model and name. A model can appear twice in one call: as a category, and as the child of another one. */
type Planned<V> = Map<StoredModel, Map<string, V>>

interface Sent {
  /** The source of each property, such as `posts.votes`. */
  readonly aggregates: Map<string, string>
  /** The visible columns of the join row, when the model has one. */
  join?: readonly string[]
}

const sent = new WeakMap<object, Sent>()

/**
 * What JSON gets beside the visible columns and the loaded relationships.
 * Only for reading, because a model without an entry gets one that is not kept. `setAggregate` and `setJoin` add to it.
 */
export function sentWith(model: object): Sent {
  return sent.get(model) ?? { aggregates: new Map() }
}

export function setAggregate(model: StoredModel, name: string, value: unknown, source: string): void {
  model[name] = value
  keptFor(model).aggregates.set(name, source)
}

/** Gives the model its join row, if the declaration has one. In `row`, its columns have the names of `joinColumns`. */
export function setJoin(model: StoredModel, declaration: Declaration, row: StoredModel): void {
  const names = joinRowNames(declaration)
  if (declaration.join === undefined || names.length === 0) return

  const { table } = declaration.join
  const values = names.map((name) => [name, readValue(table, name, row[joinColumnName(table, name)])])
  model.join = Object.fromEntries(values)
  keptFor(model).join = names.filter((name) => !isHidden(table, name))
}

function keptFor(model: object): Sent {
  const known = sentWith(model)
  sent.set(model, known)
  return known
}

/** For each model, the values that each running `update` gives it. */
const updating = new WeakMap<object, Set<object>>()

/** Knows what an `update` of the model writes at this moment. `run` also puts the values into the model. */
export async function whileChanging(model: object, values: object, run: () => Promise<void>): Promise<void> {
  const updates = updating.get(model) ?? new Set()
  // A copy, because the caller can use one object for two updates, or change it.
  const written = { ...values }
  updating.set(model, updates.add(written))
  try {
    await run()
  } finally {
    updates.delete(written)
  }
}

/** Whether `values` give the column another value than the model has now. `undefined` counts as left out. */
export function changesColumn(model: object, values: object, name: string): boolean {
  const value = (values as StoredModel)[name]
  return value !== undefined && value !== (model as StoredModel)[name]
}

/**
 * Compares with the present value and not with the one from the start of the update: when two updates overlap, the
 * second one can give the model back a value that the first one has changed.
 */
function isChanging(model: object, name: string): boolean {
  return [...(updating.get(model) ?? [])].some((values) => changesColumn(model, values, name))
}

/**
 * Runs one query for each relationship, or one for each kind that appears if it has several, for all models together,
 * and one for all aggregates of a level. The loaded relationship then hides the getter.
 * `all` throws for a relationship that is loaded. It computes every aggregate again, also one that is there.
 * `missing` skips what is there. Below the first level, it is always `missing`.
 */
export async function loadInto(
  models: readonly object[],
  query: Query<any, any>,
  mode: 'all' | 'missing',
): Promise<void> {
  const owners = [...new Set(models)] as StoredModel[]
  if (mode === 'all') refuseLoaded(owners, query)

  const plan: Plan = { assignments: [], values: new Map(), sources: new Map(), types: new Map() }
  await planLoads(owners, query, mode, plan)
  // Without an `await` from here on, no other call can load in between.
  for (const { check } of plan.assignments) check()
  for (const { apply } of plan.assignments) apply()
}

function refuseLoaded(owners: readonly StoredModel[], query: Query<any, any>): void {
  for (const name of loadsOf(query).keys()) {
    const loaded = owners.find((owner) => Object.hasOwn(owner, name))
    if (loaded === undefined) continue
    throw new Error(
      `${loaded.constructor.name}.${name} is already loaded. ` +
        'Use loadMissing(...) to load only what is missing, or read the model again.',
    )
  }
}

async function planLoads(
  owners: readonly StoredModel[],
  query: Query<any, any>,
  mode: 'all' | 'missing',
  plan: Plan,
): Promise<void> {
  await planAggregates(owners, query, mode, plan)
  for (const [name, load] of loadsOf(query)) {
    // With `all`, a model that has the relationship by now got it from another call, which `check` refuses.
    const missing = mode === 'all' ? owners : owners.filter((owner) => valueOf(owner, name, plan) === undefined)
    if ('child' in load) {
      await planRelated(missing, name, load.child, plan)
      await planLoads(relatedOf(owners, name, plan), load.child, 'missing', plan)
      continue
    }

    await planParents(missing, name, load.kinds, plan)
    const ownersByType = Map.groupBy(owners, (owner) => typeOf(owner, name, plan))
    for (const [kind, child] of Object.entries(load.kinds)) {
      await planLoads(relatedOf(ownersByType.get(kind) ?? [], name, plan), child, 'missing', plan)
    }
  }
}

async function planRelated(
  owners: readonly StoredModel[],
  name: string,
  child: Query<any, any>,
  plan: Plan,
): Promise<void> {
  const [first] = owners
  if (first === undefined) return

  const { declaration } = partsOf(first[name] as Relation<any, any, any>)
  const values = await valuesFor(owners, declaration, child)
  for (const [index, owner] of owners.entries()) planValue(owner, name, values[index], plan)
}

/** Reads each kind as a relationship of its own. */
async function planParents(
  owners: readonly StoredModel[],
  name: string,
  children: Readonly<Record<string, Query<any, any>>>,
  plan: Plan,
): Promise<void> {
  const [first] = owners
  if (first === undefined) return

  const { morph } = morphPartsOf(first[name] as MorphTo<any, any>)
  // For all owners before the first query, because an update can change a type while the query of another kind runs.
  const ownersByKind = Map.groupBy(owners, (owner) => morph.kindOf(owner))
  for (const owner of owners) noteType(owner, name, morph.typeKey, plan)

  for (const [kind, ownersOfKind] of ownersByKind) {
    const values =
      kind === null
        ? ownersOfKind.map(() => null)
        : await valuesFor(ownersOfKind, morph.declarationOf(kind), children[kind]!)
    for (const [index, owner] of ownersOfKind.entries()) planValue(owner, name, values[index], plan)
  }
}

/** The call fails when the type changes before it ends, because the loaded model must fit the type column. */
function noteType(owner: StoredModel, name: string, typeKey: string, plan: Plan): void {
  const type = owner[typeKey]
  notePlanned(plan.types, owner, name, type)
  plan.assignments.push({
    check() {
      if (owner[typeKey] === type && !isChanging(owner, typeKey)) return
      throw new Error(`${owner.constructor.name}.${name} cannot be loaded while ${typeKey} changes.`)
    },
    apply() {},
  })
}

/** The type that fits the loaded or planned value. The key does not count, because an update can empty it later. */
function typeOf(owner: StoredModel, name: string, plan: Plan): unknown {
  const { typeKey } = morphPartsOf(owner[name] as MorphTo<any, any>).morph
  return plan.types.get(owner)?.get(name) ?? owner[typeKey]
}

/** The models that were loaded before and the ones just read, which share the queries of the next level. */
function relatedOf(owners: readonly StoredModel[], name: string, plan: Plan): StoredModel[] {
  const related = owners.flatMap((owner) => valueOf(owner, name, plan)).filter((value) => value !== null)
  return [...new Set(related)] as StoredModel[]
}

async function planAggregates(
  owners: readonly StoredModel[],
  query: Query<any, any>,
  mode: 'all' | 'missing',
  plan: Plan,
): Promise<void> {
  const aggregates = aggregatesOf(query)
  if (aggregates.size === 0) return
  for (const owner of owners) refuseOtherSource(owner, aggregates, plan)

  const lacksOne = (owner: StoredModel) =>
    [...aggregates.keys()].some((name) => sourceOf(owner, name, plan) === undefined)
  const counted = mode === 'all' ? owners : owners.filter(lacksOne)
  if (counted.length === 0) return

  const valuesById = await readAggregates(query, counted.map(({ id }) => id))
  for (const owner of counted) {
    const values = valuesById.get(owner.id)
    if (values === undefined) {
      throw new Error(`${owner.constructor.name} ${owner.id} cannot be counted, because its row is gone.`)
    }

    plan.assignments.push({
      check: () => refuseOtherSource(owner, aggregates, plan),
      apply() {
        for (const [name, { source }] of aggregates) {
          // Another call can have counted while the queries ran, and its number is newer.
          const isKept = mode === 'missing' && sentWith(owner).aggregates.has(name)
          if (!isKept) setAggregate(owner, name, values.get(name), source)
        }
      },
    })
    for (const [name, { source }] of aggregates) notePlanned(plan.sources, owner, name, source)
  }
}

function refuseOtherSource(
  owner: StoredModel,
  aggregates: ReadonlyMap<string, { readonly source: string }>,
  plan: Plan,
): void {
  for (const [name, { source }] of aggregates) {
    const present = sourceOf(owner, name, plan)
    if (present === undefined || present === source) continue
    throw new Error(`${name} is already loaded from ${present}, so it cannot be loaded from ${source}.`)
  }
}

/** Undefined when the aggregate is neither loaded nor planned. */
function sourceOf(owner: StoredModel, name: string, plan: Plan): string | undefined {
  return sentWith(owner).aggregates.get(name) ?? plan.sources.get(owner)?.get(name)
}

/** Undefined when the relationship is neither loaded nor planned. */
function valueOf(owner: StoredModel, name: string, plan: Plan): unknown {
  const planned = plan.values.get(owner)?.get(name)
  if (planned !== undefined) return planned
  return Object.hasOwn(owner, name) ? (owner[name] as { value: unknown }).value : undefined
}

function planValue(owner: StoredModel, name: string, value: unknown, plan: Plan): void {
  notePlanned(plan.values, owner, name, value)
  // Read here and not in `apply`, because the getter is code of the author and can throw.
  const relation = owner[name] as object
  plan.assignments.push({
    check() {
      if (!Object.hasOwn(owner, name)) return
      throw new Error(`${owner.constructor.name}.${name} was loaded by another call in the meantime.`)
    },
    apply() {
      Object.defineProperty(relation, 'value', { value, enumerable: true })
      Object.defineProperty(owner, name, { value: relation, enumerable: true })
    },
  })
}

function notePlanned<V>(planned: Planned<V>, owner: StoredModel, name: string, value: V): void {
  const known = planned.get(owner) ?? new Map<string, V>()
  planned.set(owner, known.set(name, value))
}

export async function readOne(owner: StoredModel, declaration: Declaration): Promise<unknown> {
  const [value] = await valuesFor([owner], declaration, new Query(declaration))
  return value
}

/** What the relationship holds for each owner. */
async function valuesFor(
  owners: readonly StoredModel[],
  declaration: Declaration,
  child: Query<any, any>,
): Promise<unknown[]> {
  // An update can change the key of an owner while the query runs.
  const keys = owners.map((owner) => owner[declaration.ownKey])
  const rowsByKey = await readFor(child, declaration, [...new Set(keys)].filter((key) => key !== null))
  return owners.map((owner, index) => {
    const key = keys[index]
    const rows = rowsByKey.get(key) ?? []
    if (declaration.isList) return rows

    const [row = null] = rows
    if (row === null && key !== null && declaration.isRequired && !isNarrowed(child)) {
      const { owner: model, ownKey, related, relatedKey } = declaration
      throw new Error(
        `${model.name} ${owner.id} has the ${ownKey} ${key}, but no ${related.name} has this ${relatedKey}.`,
      )
    }
    return row
  })
}
