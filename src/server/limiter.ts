/**
 * Load limits for dashboard requests, so dashboards can't be turned into a database DoS:
 * - **a per-actor rate limit** (fixed one-minute windows, in this process) on every endpoint: a
 *   script refreshing a dashboard in a loop gets 429s with `Retry-After`. The endpoints are served
 *   from the `http.onRequest` hook, before route middleware, so the app's `throttle:api` never sees
 *   them; this limit is their only one;
 * - **a time budget per request** ({@link Limiter.within}): access checks, cache reads and the
 *   computation together get `timeoutMs`; past it the request answers 503 and its signal aborts.
 *   A client that disconnects aborts the same way;
 * - **a concurrency limit** ({@link Limiter.compute}, a semaphore): at most `maxConcurrent`
 *   computations run at once; a short queue waits (each waiter bounded by the time limit and its
 *   request's signal, and removed when it gives up), and anything beyond the queue is refused with
 *   503 instead of piling up. **A slot is freed the moment its time runs out**: the abandoned work
 *   is told through its `AbortSignal` (the engine stops before its next query) and its result is
 *   ignored, so one slow query can't hold a slot past the limit;
 * - **at most {@link MAX_IN_FLIGHT_PER_ACTOR} computations per actor**, so one actor can't take
 *   every slot; more answer 429;
 * - **coalescing**: identical requests (same cache key: same tenant, actor, row filter, widget and
 *   period) share one computation instead of running it again.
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
/** Computations one actor may have running or queued at once. */
export const MAX_IN_FLIGHT_PER_ACTOR = 2
/** Waiting computations allowed per running slot before new ones are refused. */
const QUEUE_PER_SLOT = 8
/** Actors remembered by the rate limiter; older windows are dropped first. */
const MAX_TRACKED_ACTORS = 10_000

/** What {@link createLimiter} takes. */
export interface LimiterOptions {
  /** Requests per actor per minute, or `false` for no limit. */
  readonly rateLimit: number | false
  readonly maxConcurrent: number
  readonly timeoutMs: number
  /** Milliseconds since the epoch (tests pass a fixed clock). */
  readonly now?: () => number
}

/** One computation for {@link Limiter.compute}. */
export interface ComputeTask<T> {
  /** Who asks (the per-actor in-flight cap). */
  readonly actorKey: string
  /** Identical requests share one computation; omit to never share. */
  readonly key?: string
  /** The request's signal (from {@link Limiter.within}): aborting it gives up the wait. */
  readonly signal?: AbortSignal
  /** The work; its signal aborts when the time runs out. */
  readonly work: (signal: AbortSignal) => Promise<T>
}

/** The limiter the handler uses. */
export interface Limiter {
  /** Count one request for `actorKey`; throws `rate_limited` when over the limit. */
  hit(actorKey: string): void
  /**
   * Run `work` within the time budget; the signal it gets aborts at the limit or when `signal`
   * (the request's) aborts, and the call then rejects with 503.
   */
  within<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T>
  /** Run a computation within the concurrency, per-actor and time limits (coalesced by key). */
  compute<T>(task: ComputeTask<T>): Promise<T>
}

/**
 * Create a limiter (one per handler, so tests and apps get fresh state).
 *
 * @example
 * const limiter = createLimiter({ rateLimit: 120, maxConcurrent: 4, timeoutMs: 10_000 })
 * limiter.hit('user:1')
 * await limiter.within(request.signal, (signal) =>
 *   limiter.compute({ actorKey: 'user:1', signal, work: (s) => compute(s) }))
 */
export function createLimiter(options: LimiterOptions): Limiter {
  const now = options.now ?? Date.now
  const windows = new Map<string, { start: number; count: number }>()
  const inFlight = new Map<string, number>()
  const shared = new Map<string, Promise<unknown>>()
  let running = 0
  const waiting: (() => void)[] = []

  const release = (): void => {
    const next = waiting.shift()
    if (next === undefined) running -= 1
    else next()
  }

  /** Take a slot, or wait for one until the time limit or `signal` gives up (then 503). */
  const acquire = async (signal: AbortSignal | undefined): Promise<void> => {
    if (running < options.maxConcurrent) {
      running += 1
      return
    }
    if (waiting.length >= options.maxConcurrent * QUEUE_PER_SLOT) throw unavailable()
    await new Promise<void>((resolve, reject) => {
      const give = (): void => {
        resolve()
        cleanup()
      }
      const quit = (): void => {
        const at = waiting.indexOf(give)
        if (at >= 0) waiting.splice(at, 1)
        cleanup()
        reject(unavailable())
      }
      const timer = setTimeout(quit, options.timeoutMs)
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', quit)
      }
      signal?.addEventListener('abort', quit, { once: true })
      waiting.push(give)
      if (signal?.aborted === true) quit()
    })
  }

  const run = async <T>(task: ComputeTask<T>): Promise<T> => {
    await acquire(task.signal)
    const controller = new AbortController()
    let freed = false
    const free = (): void => {
      if (freed) return
      freed = true
      release()
    }
    const timer = setTimeout(() => {
      // The slot goes back now; the abandoned work learns through the signal and is ignored.
      controller.abort(unavailable())
      free()
    }, options.timeoutMs)
    try {
      return await raceSignal(task.work(controller.signal), controller.signal)
    } finally {
      clearTimeout(timer)
      free()
    }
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
    async within(signal, work) {
      const controller = new AbortController()
      const stop = (): void => controller.abort(unavailable())
      const timer = setTimeout(stop, options.timeoutMs)
      signal?.addEventListener('abort', stop, { once: true })
      if (signal?.aborted === true) stop()
      try {
        return await raceSignal(work(controller.signal), controller.signal)
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
      }
    },
    async compute<T>(task: ComputeTask<T>): Promise<T> {
      const existing = task.key === undefined ? undefined : shared.get(task.key)
      if (existing !== undefined) return raceSignal(existing as Promise<T>, task.signal)
      const count = inFlight.get(task.actorKey) ?? 0
      if (count >= MAX_IN_FLIGHT_PER_ACTOR)
        throw new DashboardsProblem('rate_limited', [], { retryAfter: 1 })
      inFlight.set(task.actorKey, count + 1)
      const promise = run(task).finally(() => {
        const left = (inFlight.get(task.actorKey) ?? 1) - 1
        if (left <= 0) inFlight.delete(task.actorKey)
        else inFlight.set(task.actorKey, left)
        if (task.key !== undefined && shared.get(task.key) === promise) shared.delete(task.key)
      })
      // A follower may be the only one still listening: the rejection must never go unhandled.
      promise.catch(() => undefined)
      if (task.key !== undefined) shared.set(task.key, promise)
      return raceSignal(promise, task.signal)
    },
  }
}

function unavailable(): DashboardsProblem {
  return new DashboardsProblem('service_unavailable', [], { retryAfter: 5 })
}

/**
 * `promise`, or a rejection with the signal's reason as soon as it aborts. The promise keeps
 * running; its own rejection is swallowed so it never surfaces as unhandled.
 */
function raceSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  promise.catch(() => undefined)
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(reasonOf(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(reasonOf(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function reasonOf(signal: AbortSignal): unknown {
  return signal.reason instanceof DashboardsProblem ? signal.reason : unavailable()
}
