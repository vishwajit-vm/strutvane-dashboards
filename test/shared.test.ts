/** Period math (UTC), exact number aggregation, and the browser-safe entry point. */
import { describe, expect, test } from 'vitest'
import * as entry from '../src/index.ts'
import { Accumulator, resultOf, toNumber } from '../src/server/numbers.ts'
import {
  addBuckets,
  bucketStarts,
  coversInterval,
  maxBucketsFor,
  parsePeriod,
  previousWindow,
  startOfBucket,
  statWindow,
  subtractPeriod,
  trendWindow,
} from '../src/shared/period.ts'

const d = (iso: string) => new Date(iso)
const iso = (date: Date) => date.toISOString()

describe('periods', () => {
  test('parsePeriod accepts whole numbers and h/d/w/m/y up to ten years', () => {
    expect(parsePeriod('30d')).toEqual({ count: 30, unit: 'd' })
    expect(parsePeriod('24h')).toEqual({ count: 24, unit: 'h' })
    expect(parsePeriod('10y')).toEqual({ count: 10, unit: 'y' })
    for (const bad of ['11y', '0d', '01d', '30', 'd', '30 d', '30days', '1.5d', '-1d', '99999h'])
      expect(parsePeriod(bad), bad).toBeUndefined()
  })

  test('subtractPeriod clamps month ends and handles every unit', () => {
    expect(iso(subtractPeriod(d('2026-03-31T10:00:00Z'), { count: 1, unit: 'm' }))).toBe(
      '2026-02-28T10:00:00.000Z',
    )
    expect(iso(subtractPeriod(d('2024-02-29T00:00:00Z'), { count: 1, unit: 'y' }))).toBe(
      '2023-02-28T00:00:00.000Z',
    )
    expect(iso(subtractPeriod(d('2026-01-15T00:00:00Z'), { count: 2, unit: 'm' }))).toBe(
      '2025-11-15T00:00:00.000Z',
    )
    expect(iso(subtractPeriod(d('2026-11-18T12:00:00Z'), { count: 2, unit: 'w' }))).toBe(
      '2026-11-04T12:00:00.000Z',
    )
    expect(iso(subtractPeriod(d('2026-11-18T12:00:00Z'), { count: 3, unit: 'h' }))).toBe(
      '2026-11-18T09:00:00.000Z',
    )
  })

  test('bucket starts: hour, day, Monday weeks, months', () => {
    const at = d('2026-11-22T23:59:59.999Z') // a Sunday
    expect(iso(startOfBucket(at, 'hour'))).toBe('2026-11-22T23:00:00.000Z')
    expect(iso(startOfBucket(at, 'day'))).toBe('2026-11-22T00:00:00.000Z')
    expect(iso(startOfBucket(at, 'week'))).toBe('2026-11-16T00:00:00.000Z')
    expect(iso(startOfBucket(d('2026-11-16T00:00:00Z'), 'week'))).toBe('2026-11-16T00:00:00.000Z')
    expect(iso(startOfBucket(at, 'month'))).toBe('2026-11-01T00:00:00.000Z')
    expect(iso(addBuckets(d('2026-12-01T00:00:00Z'), 'month', 1))).toBe('2027-01-01T00:00:00.000Z')
    expect(iso(addBuckets(d('2026-12-01T00:00:00Z'), 'hour', 2))).toBe('2026-12-01T02:00:00.000Z')
  })

  test('windows: rolling stats, the previous window, and whole-bucket trends', () => {
    const now = d('2026-11-18T12:00:00Z')
    const window = statWindow(now, { count: 7, unit: 'd' })
    expect(iso(window.from)).toBe('2026-11-11T12:00:00.000Z')
    const before = previousWindow(window, { count: 7, unit: 'd' })
    expect([iso(before.from), iso(before.to)]).toEqual([
      '2026-11-04T12:00:00.000Z',
      '2026-11-11T12:00:00.000Z',
    ])
    const months = trendWindow(now, { count: 6, unit: 'm' }, 'month')
    expect(bucketStarts(months.from, months.to, 'month').map((x) => iso(x).slice(0, 7))).toEqual([
      '2026-06',
      '2026-07',
      '2026-08',
      '2026-09',
      '2026-10',
      '2026-11',
    ])
    const atMidnight = trendWindow(d('2026-11-18T00:00:00Z'), { count: 7, unit: 'd' }, 'day')
    expect(bucketStarts(atMidnight.from, atMidnight.to, 'day')).toHaveLength(7)
  })

  test('bucket bounds and coverage checks', () => {
    expect(maxBucketsFor({ count: 7, unit: 'd' }, 'hour')).toBe(169)
    expect(maxBucketsFor({ count: 1, unit: 'y' }, 'day')).toBe(367)
    expect(coversInterval({ count: 1, unit: 'd' }, 'week')).toBe(false)
    expect(coversInterval({ count: 1, unit: 'w' }, 'week')).toBe(true)
    expect(coversInterval({ count: 1, unit: 'm' }, 'month')).toBe(true)
    expect(coversInterval({ count: 4, unit: 'w' }, 'month')).toBe(false)
    expect(coversInterval({ count: 31, unit: 'd' }, 'month')).toBe(true)
  })
})

describe('numbers', () => {
  test('decimal sums are exact; doubles sum as floats', () => {
    const acc = new Accumulator(2, false)
    for (const v of ['0.10', '0.20', 0.1, null, undefined, 'abc', '3']) acc.add(v)
    expect(acc.rows).toBe(7)
    expect(acc.count).toBe(4)
    expect(acc.sum()).toBe(3.4)
    expect(acc.min()).toBe(0.1)
    expect(acc.max()).toBe(3)
    const float = new Accumulator(0, true)
    float.add(0.1)
    float.add(0.2)
    expect(float.sum()).toBeCloseTo(0.3, 12)
  })

  test('negatives, bigints, big values and integer columns', () => {
    const acc = new Accumulator(2, false)
    acc.add('-1.25')
    acc.add('-0.05')
    expect(acc.sum()).toBe(-1.3)
    const ints = new Accumulator(0, false)
    ints.add(5n)
    ints.add('7')
    ints.add(9_007_199_254_740_991)
    expect(ints.sum()).toBe(9_007_199_254_741_003)
    const tiny = new Accumulator(4, false)
    tiny.add('0.0001')
    expect(tiny.sum()).toBe(0.0001)
  })

  test('empty accumulators: count 0, sum 0, avg/min/max null', () => {
    const acc = new Accumulator(2, false)
    expect(resultOf('count', acc)).toBe(0)
    expect(resultOf('sum', acc)).toBe(0)
    expect(resultOf('avg', acc)).toBeNull()
    expect(resultOf('min', acc)).toBeNull()
    expect(resultOf('max', acc)).toBeNull()
    expect(acc.sum()).toBeNull()
  })

  test('toNumber accepts numbers, bigints and numeric text only', () => {
    expect(toNumber(Number.NaN)).toBeUndefined()
    expect(toNumber(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(toNumber(' 12.5 ')).toBe(12.5)
    expect(toNumber('1e3')).toBeUndefined()
    expect(toNumber(true)).toBeUndefined()
  })
})

test('the root entry is browser-safe and exposes the wire constants', () => {
  expect(entry.WIRE_VERSION).toBe(1)
  expect(entry.DEFAULT_BASE_PATH).toBe('/api/_dashboards')
  expect(entry.MAX_BUCKETS).toBe(400)
  expect(typeof entry.formatMessage).toBe('function')
})
