import { isNarrowed, loadsOf, Query, readFor } from './query.ts'
import type { Declaration } from './related-rows.ts'
import { partsOf } from './relations.ts'
import type { Relation } from './relations.ts'

type StoredModel = Record<string, unknown>

/** What one name in `with` asks for. */
export interface Load {
  readonly child: Query<any, any>
  readonly hasCallback: boolean
}

/** Runs one query for each relationship, for all models together. The loaded relationship then hides the getter. */
export async function loadInto(models: readonly object[], query: Query<any, any>): Promise<void> {
  const owners = models as readonly StoredModel[]
  const [first] = owners
  if (first === undefined) return

  for (const [name, { child }] of loadsOf(query)) {
    const { declaration } = partsOf(first[name] as Relation<any, any, any>)
    const values = await valuesFor(owners, declaration, child)
    // Owners with the same key have the same model.
    const related = new Set(values.flat().filter((value) => value !== null))
    await loadInto([...related] as object[], child)
    for (const [index, owner] of owners.entries()) {
      const relation = owner[name] as object
      Object.defineProperty(relation, 'value', { value: values[index], enumerable: true })
      Object.defineProperty(owner, name, { value: relation, enumerable: true })
    }
  }
}

export async function readOne(owner: StoredModel, declaration: Declaration): Promise<unknown> {
  const [value] = await valuesFor([owner], declaration, new Query(declaration.related))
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

    // ponytail: a hasOne reads every matching row to keep the first one. Pick it in the query when there are many.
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
