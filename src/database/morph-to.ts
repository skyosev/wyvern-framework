import { sql } from 'kysely'
import { columnName, columnOf } from './columns.ts'
import { parameter } from './connection.ts'
import { readOne } from './loading.ts'
import type { ModelDefinition } from './model.ts'
import type { Conditions } from './query.ts'
import { aliasOf, relatedExists } from './related-rows.ts'
import type { Declaration, Expression } from './related-rows.ts'
import type { InstanceOf, morph } from './relations.ts'

type StoredModel = Record<string, unknown>

/** What a getter says about a relationship whose related model is one of several kinds. */
export interface Morph {
  readonly owner: ModelDefinition
  readonly typeKey: string
  readonly key: string
  readonly kinds: Readonly<Record<string, ModelDefinition>>
  /** `null` when one of the two columns is empty. Throws for a name that is no kind. */
  kindOf(owner: StoredModel): string | null
  /** A kind as a relationship by `id` whose missing row is no error. */
  declarationOf(kind: string): Declaration
}

/** Not a method, because applications have relationships too. */
export let morphPartsOf: (relation: MorphTo<any, any, any>) => { owner: StoredModel; morph: Morph }

/**
 * `TK` is the column with the kind, and `Kinds` has the model class of each kind. `Empty` is `null` when that column
 * can be empty.
 */
export class MorphTo<TK extends PropertyKey, Kinds, Empty = never> {
  declare readonly [morph]: { typeKey: TK; kinds: Kinds; empty: Empty }
  readonly #owner: StoredModel
  readonly #morph: Morph

  static {
    morphPartsOf = (relation) => ({ owner: relation.#owner, morph: relation.#morph })
    // Not a member of the class, because only the type of a loaded relationship has it.
    Object.defineProperty(this.prototype, 'value', {
      get(this: MorphTo<PropertyKey, unknown>) {
        const { owner, typeKey, kinds } = this.#morph
        throw new Error(
          `This ${owner.name} was read without its relationship to ${Object.keys(kinds).join(' or ')} (${typeKey}). ` +
            'Add it to with(...), or read it with .get().',
        )
      },
    })
  }

  constructor(owner: object, declared: Pick<Morph, 'owner' | 'typeKey' | 'key' | 'kinds'>) {
    const { owner: model, typeKey, key, kinds } = declared
    this.#owner = owner as StoredModel
    this.#morph = {
      owner: model,
      typeKey,
      key,
      kinds,
      kindOf(row) {
        const kind = row[typeKey] as string | null
        if (kind === null) return null
        if (!Object.hasOwn(kinds, kind)) {
          throw new Error(`${model.name}.${typeKey} holds "${kind}", which is not a kind of this relationship.`)
        }
        return row[key] === null ? null : kind
      },
      declarationOf: (kind) => ({
        owner: model,
        related: kinds[kind]!,
        ownKey: key,
        relatedKey: 'id',
        fixed: {},
        steps: [],
        isList: false,
        isRequired: false,
      }),
    }
  }

  /** Always runs a query, also when the relationship is loaded. */
  async get(): Promise<{ [K in keyof Kinds]: InstanceOf<Kinds[K]> }[keyof Kinds] | null> {
    checkMorph(this.#morph)
    const kind = this.#morph.kindOf(this.#owner)
    if (kind === null) return null
    return (await readOne(this.#owner, this.#morph.declarationOf(kind))) as InstanceOf<Kinds[keyof Kinds]> | null
  }
}

/** Not in the constructor, because an error in a getter does not reach the application as it is. */
export function checkMorph({ owner, typeKey, key }: Morph): void {
  if (columnOf(owner, typeKey).kind === 'text' && columnOf(owner, key).kind === 'integer') return
  throw new Error(
    `${owner.name}.${typeKey} must hold text and ${owner.name}.${key} whole numbers, because they name a model.`,
  )
}

/** An object with something for some of the kinds, from a call for the relationship `name`. */
export function checkChoice({ owner, kinds }: Morph, name: string, choice: object): void {
  const chosen = Object.keys(choice)
  if (chosen.length === 0) throw new Error(`${name} needs at least one kind.`)

  const unknown = chosen.find((kind) => !Object.hasOwn(kinds, kind))
  if (unknown !== undefined) throw new Error(`${owner.name}.${name} has no kind "${unknown}".`)
}

/**
 * Whether the row at `level` has a parent, and with `conditions` one of the kinds in them that matches. The result is
 * `null` when the type column is.
 */
export function parentExists(
  morph: Morph,
  name: string,
  level: number,
  conditions?: Record<string, ((query: Conditions<any, any>) => unknown) | undefined>,
): Expression {
  checkMorph(morph)
  if (conditions !== undefined) checkChoice(morph, name, conditions)
  const type = sql.id(aliasOf(level), columnName(morph.owner, morph.typeKey))
  const matches = Object.keys(conditions ?? morph.kinds).map((kind) => {
    const isFound = relatedExists(morph.declarationOf(kind), level, conditions?.[kind])
    return sql`(${type} = ${parameter(kind)} and ${isFound})`
  })
  return sql`(${sql.join(matches, sql` or `)})`
}

/** The relationships with several kinds that are loaded into the model, by their name. */
export function loadedMorphs(model: object): [name: string, morph: Morph][] {
  return Object.entries(model).flatMap(([name, value]) =>
    value instanceof MorphTo ? [[name, morphPartsOf(value).morph]] : [],
  )
}
