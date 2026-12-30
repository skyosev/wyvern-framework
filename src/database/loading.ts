import { aggregatesOf, isNarrowed, loadsOf, Query, readAggregates, readFor } from './query.ts'
import { targetOf } from './related-rows.ts'
import type { Declaration } from './related-rows.ts'
import { partsOf } from './relations.ts'
import type { Relation } from './relations.ts'

type StoredModel = Record<string, unknown>

/** What one name in `with` asks for. */
export interface Load {
  readonly child: Query<any, any>
  readonly hasCallback: boolean
}

/** One result, held back until every query has succeeded. */
interface Assignment {
  check(): void
  apply(): void
}

/** What a call has read, and not yet put into the models. */
interface Plan {
  readonly assignments: Assignment[]
  /**
   * By model and name: the value of a relationship, or the source of an aggregate. A model can appear twice in one
   * call: as a category, and as the child of another one.
   */
  readonly values: Map<StoredModel, Map<string, unknown>>
}

interface Sent {
  /** The source of each property, such as `posts.votes`. */
  readonly aggregates: Map<string, string>
}

const sent = new WeakMap<object, Sent>()

/** What JSON gets beside the visible columns and the loaded relationships. */
export function sentWith(model: object): Sent {
  const found = sent.get(model) ?? { aggregates: new Map() }
  sent.set(model, found)
  return found
}

export function setAggregate(model: StoredModel, name: string, value: unknown, source: string): void {
  model[name] = value
  sentWith(model).aggregates.set(name, source)
}

/**
 * Runs one query for each relationship, for all models together, and one for all aggregates of a level. The loaded
 * relationship then hides the getter.
 * `all` throws for a relationship that is loaded and counts again, `missing` skips what is there. Below the first
 * level, it is always `missing`.
 */
export async function loadInto(
  models: readonly object[],
  query: Query<any, any>,
  mode: 'all' | 'missing',
): Promise<void> {
  const owners = [...new Set(models)] as StoredModel[]
  if (mode === 'all') refuseLoaded(owners, query)

  const plan: Plan = { assignments: [], values: new Map() }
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
  for (const [name, { child }] of loadsOf(query)) {
    // With `all`, a model that has the relationship by now got it from another call, which `check` refuses.
    const missing = mode === 'all' ? owners : owners.filter((owner) => valueOf(owner, name, plan) === undefined)
    const [first] = missing
    if (first !== undefined) {
      const { declaration } = partsOf(first[name] as Relation<any, any, any>)
      const values = await valuesFor(missing, declaration, child)
      for (const [index, owner] of missing.entries()) planValue(owner, name, values[index], plan)
    }

    // The models that were loaded before and the ones just read share the queries of the next level.
    const related = new Set(owners.flatMap((owner) => valueOf(owner, name, plan)).filter((value) => value !== null))
    await planLoads([...related] as StoredModel[], child, 'missing', plan)
  }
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
    for (const [name, { source }] of aggregates) notePlanned(owner, name, source, plan)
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
function sourceOf(owner: StoredModel, name: string, plan: Plan): unknown {
  return sentWith(owner).aggregates.get(name) ?? plan.values.get(owner)?.get(name)
}

/** Undefined when the relationship is neither loaded nor planned. */
function valueOf(owner: StoredModel, name: string, plan: Plan): unknown {
  const planned = plan.values.get(owner)?.get(name)
  if (planned !== undefined) return planned
  return Object.hasOwn(owner, name) ? (owner[name] as { value: unknown }).value : undefined
}

function planValue(owner: StoredModel, name: string, value: unknown, plan: Plan): void {
  notePlanned(owner, name, value, plan)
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

function notePlanned(owner: StoredModel, name: string, value: unknown, plan: Plan): void {
  const values = plan.values.get(owner) ?? new Map<string, unknown>()
  plan.values.set(owner, values.set(name, value))
}

export async function readOne(owner: StoredModel, declaration: Declaration): Promise<unknown> {
  const [value] = await valuesFor([owner], declaration, new Query(targetOf(declaration)))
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
