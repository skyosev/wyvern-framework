import type { CreateOf, ModelClass } from './model.ts'

/** A column for the id of another row also takes a factory, which then makes that row. */
export type FactoryValues<V> = { [K in keyof V]: V[K] | (Extract<V[K], number> extends never ? never : Factory<any>) }

type Values<T extends ModelClass> = CreateOf<InstanceType<T>>

/** What the types hide, because `ModelClass` matches any model. */
interface Creatable<T extends ModelClass> {
  create(values: Record<string, unknown>): Promise<InstanceType<T>>
}

export class Factory<T extends ModelClass> {
  readonly #model: T
  readonly #define: (n: number) => FactoryValues<Values<T>>
  #count = 0

  constructor(model: T, define: (n: number) => FactoryValues<Values<T>>) {
    this.#model = model
    this.#define = define
  }

  async create(values: Partial<Values<T>> = {}): Promise<InstanceType<T>> {
    const replaced = Object.entries(values).filter(([, value]) => value !== undefined)
    const all: Record<string, unknown> = { ...this.#define(++this.#count), ...Object.fromEntries(replaced) }
    for (const [name, value] of Object.entries(all)) {
      if (value instanceof Factory) all[name] = (await value.create()).id
    }
    return (this.#model as unknown as Creatable<T>).create(all)
  }

  /** One after another, so that the ids have the order of the numbers. */
  async createMany(count: number, values?: Partial<Values<T>>): Promise<InstanceType<T>[]> {
    const models: InstanceType<T>[] = []
    while (models.length < count) models.push(await this.create(values))
    return models
  }
}

/** Makes models with default values. `n` counts up from 1, so that a unique column gets another value each time. */
export function factory<T extends ModelClass>(
  model: T,
  define: (n: number) => FactoryValues<CreateOf<InstanceType<T>>>,
): Factory<T> {
  return new Factory(model, define)
}
