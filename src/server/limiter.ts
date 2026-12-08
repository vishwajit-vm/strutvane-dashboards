/**
 * Load limits for widget computations, so dashboards can't be turned into a database DoS:
 * - **a per-actor rate limit** (fixed one-minute windows, in this process): a script refreshing a
 *   dashboard in a loop gets 429s with `Retry-After`;
 * - **a concurrency limit** (a semaphore): at most `maxConcurrent` computations run at once, a
 *   short queue waits, and anything beyond the queue is refused with 503 instead of piling up;
 * - **a time limit**: a computation slower than `timeoutMs` answers 503. Its slot stays taken until
 *   the query really finishes, so slow queries can't stack past the concurrency limit.
 *
 * The limits are per process. A cluster multiplies them; the result cache (shared when the app's
 * cache store is) carries most of the load. A shared limiter is a framework gap (RFC).
 *
 * @module
 */
import { DashboardsProblem } from './problems.ts'

/** Default limits. */
export const DEFAULT_RATE_LIMIT = 120
export const DEFAULT_MAX_CONCURRENT = 4
export const DEFAULT_TIMEOUT_MS = 10_000
/** Waiting computations allowed per running slot before new ones are refused. */
const QUEUE_PER_SLOT = 8
/** Actors remembered by the rate limiter; older windows are dropped first. */
const MAX_TRACKED_ACTORS = 10_000

/** What {@link createLimiter} takes. */
export interface LimiterOptions {
  /** Widget requests per actor per minute, or `false` for no limit. */
  readonly rateLimit: number | false
  readonly maxConcurrent: number
  readonly timeoutMs: number
  /** Milliseconds since the epoch (tests pass a fixed clock). */
  readonly now?: () => number
}

/** The limiter the handler uses. */
export interface Limiter {
  /** Count one request for `actorKey`; throws `rate_limited` when over the limit. */
  hit(actorKey: string): void
  /** Run `work` within the concurrency and time limits. */
  run<T>(work: () => Promise<T>): Promise<T>
}

/**
 * Create a limiter (one per handler, so tests and apps get fresh state).
 *
 * @example
 * const limiter = createLimiter({ rateLimit: 120, maxConcurrent: 4, timeoutMs: 10_000 })
 * limiter.hit('user:1'); await limiter.run(() => compute())
 */
export function createLimiter(options: LimiterOptions): Limiter {
  const now = options.now ?? Date.now
  const windows = new Map<string, { start: number; count: number }>()
  let running = 0
  const waiting: (() => void)[] = []

  const release = (): void => {
    const next = waiting.shift()
    if (next === undefined) running -= 1
    else next()
  }

  const acquire = async (): Promise<void> => {
    if (running < options.maxConcurrent) {
      running += 1
      return
    }
    if (waiting.length >= options.maxConcurrent * QUEUE_PER_SLOT)
      throw new DashboardsProblem('service_unavailable', [], { retryAfter: 5 })
    await new Promise<void>((resolve) => waiting.push(resolve))
  }

  return {
    hit(actorKey) {
      if (options.rateLimit === false) return
      const at = now()
      const minute = at - (at % 60_000)
      const current = windows.get(actorKey)
      if (current === undefined || current.start !== minute) {
        windows.delete(actorKey)
        if (windows.size >= MAX_TRACKED_ACTORS) {
          const oldest = windows.keys().next()
          if (oldest.done !== true) windows.delete(oldest.value)
        }
        windows.set(actorKey, { start: minute, count: 1 })
        return
      }
      current.count += 1
      if (current.count > options.rateLimit)
        throw new DashboardsProblem('rate_limited', [], {
          retryAfter: Math.max(1, Math.ceil((minute + 60_000 - at) / 1000)),
        })
    },
    async run(work) {
      await acquire()
      const task = work().finally(release)
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new DashboardsProblem('service_unavailable', [], { retryAfter: 5 })),
          options.timeoutMs,
        )
      })
      // The task keeps running after a timeout; its own rejection must not go unhandled.
      task.catch(() => undefined)
      try {
        return await Promise.race([task, timeout])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
