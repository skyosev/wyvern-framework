import type { ControlledTransaction } from 'kysely'
import type { System } from '../settings.ts'

const LONG_WAIT = 30_000
const WAITS_FOR_NESTED =
  'A query is waiting for a nested transaction to end. Does that transaction wait for work of its outer transaction?'

export type TransactionHandle = ControlledTransaction<any, string[]>

/** Knows who may use the connection of a transaction, and until when. */
export class Transaction {
  readonly handle: TransactionHandle
  readonly outer: Transaction | undefined
  /** Each query directly in a transaction for tests has a savepoint, so one that fails does not break the others. */
  readonly isForTest: boolean
  hasEnded = false
  /**
   * The first error of a query that broke this transaction, from Postgres or from the signal that cancelled the query.
   * After it, Postgres saves none of the writes.
   */
  failure: unknown
  readonly #log: System['log']
  /** Set while somebody holds the transaction or waits for it. */
  #lastTurn: Promise<void> | undefined
  #isHeldByNested = false

  constructor(handle: TransactionHandle, outer: Transaction | undefined, log: System['log'], isForTest = false) {
    this.handle = handle
    this.outer = outer
    this.isForTest = isForTest
    this.#log = log
  }

  assertOpen(): void {
    if (this.hasEnded) throw alreadyEnded('a transaction')
    this.outer?.assertOpen()
  }

  /**
   * Waits for its turn, and gives the function that ends the turn. There is one holder at a time: a query, or a nested
   * transaction until it ends. Else a nested transaction that fails would remove the rows of a query beside it.
   */
  async hold(kind: 'query' | 'transaction', signal?: AbortSignal): Promise<() => void> {
    const before = this.#lastTurn
    const turn = Promise.withResolvers<void>()
    this.#lastTurn = turn.promise
    const passOn = () => {
      if (this.#lastTurn === turn.promise) this.#lastTurn = undefined
      turn.resolve()
    }

    if (before !== undefined) {
      try {
        await this.#waitFor(before, signal)
        this.assertOpen()
      } catch (error) {
        // Only after the holder has ended. Else the next query runs in the middle of a nested transaction.
        void before.then(passOn)
        throw error
      }
    }
    this.#isHeldByNested = kind === 'transaction'
    return () => {
      this.#isHeldByNested = false
      passOn()
    }
  }

  async #waitFor(before: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    const warning = setTimeout(() => {
      if (this.#isHeldByNested) this.#log(WAITS_FOR_NESTED)
    }, LONG_WAIT)
    try {
      await unlessAborted(before, signal)
    } catch (error) {
      if (!this.#isHeldByNested) throw error
      this.#log(WAITS_FOR_NESTED)
      throw new Error(WAITS_FOR_NESTED, { cause: error })
    } finally {
      clearTimeout(warning)
    }
  }

  /** Refuses new and waiting work, and waits for the holder. */
  async end(): Promise<void> {
    this.hasEnded = true
    await this.#lastTurn
  }
}

export function alreadyEnded(owner: string): Error {
  return new Error(`This query belongs to ${owner} that already ended. Is an \`await\` missing?`)
}

/** Rejects with the reason of the signal when that comes first. */
export async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work

  const aborted = Promise.withResolvers<never>()
  const abort = () => aborted.reject(signal.reason)
  if (signal.aborted) abort()
  signal.addEventListener('abort', abort)
  try {
    return await Promise.race([work, aborted.promise])
  } finally {
    // One signal can serve many queries, and each listener would stay until the signal is gone.
    signal.removeEventListener('abort', abort)
  }
}
