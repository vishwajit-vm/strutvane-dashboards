/**
 * Calendar math for periods and time buckets, in UTC only.
 *
 * Why UTC and why here (not in SQL): the framework's 0.4 query builder has no `GROUP BY`, so the
 * bucket of each row is decided in JavaScript. Doing it in one place, in UTC, makes SQLite,
 * PostgreSQL and MySQL agree by construction (no `date_trunc` vs `strftime` differences, no server
 * time zone). Per-user time zones are a later addition (RFC "Later").
 *
 * Browser-safe: no Node APIs.
 *
 * @module
 */
import type { BucketInterval, PeriodSpec } from './contract.ts'

/** A parsed {@link PeriodSpec}. */
export interface Period {
  readonly count: number
  readonly unit: 'h' | 'd' | 'w' | 'm' | 'y'
}

/** A half-open time window `[from, to)`. */
export interface TimeWindow {
  readonly from: Date
  readonly to: Date
}

const PERIOD = /^([1-9]\d{0,3})([hdwmy])$/

/** Upper bounds, in hours, used to bound work before any query runs. */
const UNIT_HOURS: Readonly<Record<Period['unit'], number>> = Object.freeze({
  h: 1,
  d: 24,
  w: 168,
  m: 744,
  y: 8784,
})
const INTERVAL_MIN_HOURS: Readonly<Record<BucketInterval, number>> = Object.freeze({
  hour: 1,
  day: 24,
  week: 168,
  month: 672,
})

/** The longest period a widget may cover: ten years, so one request can't scan forever. */
export const MAX_PERIOD_HOURS: number = 10 * 8784

/** The most buckets one trend may draw (a year of days fits; an hourly year doesn't). */
export const MAX_BUCKETS: number = 400

/**
 * Parse a period spec, or `undefined` when it isn't one (or is longer than ten years).
 *
 * @example
 * parsePeriod('30d') // { count: 30, unit: 'd' }
 * parsePeriod('30 days') // undefined
 */
export function parsePeriod(spec: string): Period | undefined {
  const match = PERIOD.exec(spec)
  if (match === null) return undefined
  const count = Number(match[1])
  const unit = match[2] as Period['unit']
  if (count * UNIT_HOURS[unit] > MAX_PERIOD_HOURS) return undefined
  return { count, unit }
}

/**
 * `at` moved back by `period`. Months and years keep the day of the month when it exists and
 * clamp to the month's last day otherwise (31 March minus a month is 28 or 29 February).
 *
 * @example
 * subtractPeriod(new Date('2026-03-31T00:00:00Z'), { count: 1, unit: 'm' }) // 2026-02-28
 */
export function subtractPeriod(at: Date, period: Period): Date {
  const t = at.getTime()
  switch (period.unit) {
    case 'h':
      return new Date(t - period.count * 3_600_000)
    case 'd':
      return new Date(t - period.count * 86_400_000)
    case 'w':
      return new Date(t - period.count * 7 * 86_400_000)
    case 'm':
      return addMonths(at, -period.count)
    case 'y':
      return addMonths(at, -12 * period.count)
  }
}

function addMonths(at: Date, months: number): Date {
  const year = at.getUTCFullYear()
  const month = at.getUTCMonth() + months
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const day = Math.min(at.getUTCDate(), lastDay)
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      at.getUTCHours(),
      at.getUTCMinutes(),
      at.getUTCSeconds(),
      at.getUTCMilliseconds(),
    ),
  )
}

/**
 * The start of the bucket `at` falls in (weeks start on Monday, ISO 8601).
 *
 * @example
 * startOfBucket(new Date('2026-11-18T12:34:00Z'), 'week') // 2026-11-16T00:00:00Z (a Monday)
 */
export function startOfBucket(at: Date, interval: BucketInterval): Date {
  const y = at.getUTCFullYear()
  const m = at.getUTCMonth()
  const d = at.getUTCDate()
  switch (interval) {
    case 'hour':
      return new Date(Date.UTC(y, m, d, at.getUTCHours()))
    case 'day':
      return new Date(Date.UTC(y, m, d))
    case 'week': {
      const sinceMonday = (at.getUTCDay() + 6) % 7
      return new Date(Date.UTC(y, m, d - sinceMonday))
    }
    case 'month':
      return new Date(Date.UTC(y, m, 1))
  }
}

/**
 * `at` moved forward by `steps` buckets.
 *
 * @example
 * addBuckets(new Date('2026-01-31T00:00:00Z'), 'month', 1) // 2026-02-28 (use bucket starts)
 */
export function addBuckets(at: Date, interval: BucketInterval, steps: number): Date {
  switch (interval) {
    case 'hour':
      return new Date(at.getTime() + steps * 3_600_000)
    case 'day':
      return new Date(at.getTime() + steps * 86_400_000)
    case 'week':
      return new Date(at.getTime() + steps * 7 * 86_400_000)
    case 'month':
      return addMonths(at, steps)
  }
}

/**
 * The window of a rolling stat: `[now - period, now)`.
 *
 * @example
 * statWindow(now, { count: 30, unit: 'd' })
 */
export function statWindow(now: Date, period: Period): TimeWindow {
  return { from: subtractPeriod(now, period), to: now }
}

/**
 * The window just before `window`, of the same period (for "vs previous period").
 *
 * @example
 * previousWindow(statWindow(now, p), p)
 */
export function previousWindow(window: TimeWindow, period: Period): TimeWindow {
  return { from: subtractPeriod(window.from, period), to: window.from }
}

/**
 * The window of a trend: whole buckets, ending with the bucket `now` is in. `30d` by `day` is 30
 * buckets, today included; `6m` by `month` is this month and the five before it.
 *
 * @example
 * trendWindow(new Date('2026-11-18T12:00:00Z'), { count: 7, unit: 'd' }, 'day')
 * // { from: 2026-11-12T00:00Z, to: 2026-11-19T00:00Z }
 */
export function trendWindow(now: Date, period: Period, interval: BucketInterval): TimeWindow {
  const to = addBuckets(startOfBucket(now, interval), interval, 1)
  const from = addBuckets(startOfBucket(subtractPeriod(now, period), interval), interval, 1)
  return { from, to }
}

/**
 * Every bucket start in `[from, to)`.
 *
 * @example
 * bucketStarts(window.from, window.to, 'day').length // 7
 */
export function bucketStarts(from: Date, to: Date, interval: BucketInterval): Date[] {
  const out: Date[] = []
  for (
    let at = startOfBucket(from, interval);
    at < to && out.length <= MAX_BUCKETS;
    at = addBuckets(at, interval, 1)
  )
    out.push(at)
  return out
}

/**
 * An upper bound on the buckets `period` by `interval` can produce (for definition-time checks).
 *
 * @example
 * maxBucketsFor({ count: 7, unit: 'd' }, 'hour') // 169
 */
export function maxBucketsFor(period: Period, interval: BucketInterval): number {
  return Math.ceil((period.count * UNIT_HOURS[period.unit]) / INTERVAL_MIN_HOURS[interval]) + 1
}

/**
 * Is `period` at least one `interval` long (so a trend has at least one bucket)?
 *
 * @example
 * coversInterval({ count: 1, unit: 'd' }, 'week') // false
 */
export function coversInterval(period: Period, interval: BucketInterval): boolean {
  // Months and years always hold a whole month; otherwise compare against the longest bucket.
  if (interval === 'month' && (period.unit === 'm' || period.unit === 'y')) return true
  const longest = interval === 'month' ? 744 : INTERVAL_MIN_HOURS[interval]
  return period.count * UNIT_HOURS[period.unit] >= longest
}
