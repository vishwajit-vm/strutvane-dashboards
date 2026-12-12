/**
 * Type-level tests: misuse of the definition API fails to compile (checked by `tsc` and by
 * vitest's typecheck mode). Each `@ts-expect-error` must stay an error, or the build fails.
 */
import { describe, expectTypeOf, test } from 'vitest'
import type { WidgetData } from '../src/index.ts'
import {
  type ColumnsOf,
  count,
  defineDashboard,
  stat,
  sum,
  table,
  trend,
  type Widget,
} from '../src/server/index.ts'
import { Invoice } from './support/fixture.ts'

describe('definition types', () => {
  test('column names come from the generated model types', () => {
    expectTypeOf<'total'>().toMatchTypeOf<ColumnsOf<typeof Invoice>>()
    expectTypeOf<'nope'>().not.toMatchTypeOf<ColumnsOf<typeof Invoice>>()
    expectTypeOf<ColumnsOf<{ name: string; prototype: object }>>().toEqualTypeOf<string>()
  })

  test('valid definitions compile and produce widgets', () => {
    const w = stat({
      name: 'revenue',
      label: 'Revenue',
      model: Invoice,
      aggregate: sum('total'),
      dateField: 'issued_on',
      periods: ['30d', '12w', '6m', '1y', '24h'],
      compare: true,
    })
    expectTypeOf(w).toEqualTypeOf<Widget>()
  })

  test('misuse fails to compile', () => {
    // @ts-expect-error: an unknown column
    stat({ name: 'a', label: 'A', model: Invoice, aggregate: sum('totl') })
    // @ts-expect-error: an unknown date column
    stat({ name: 'a', label: 'A', model: Invoice, aggregate: count(), dateField: 'issued' })
    stat({
      name: 'a',
      label: 'A',
      model: Invoice,
      aggregate: count(),
      dateField: 'issued_on',
      // @ts-expect-error: a period that is not `<n><h|d|w|m|y>`
      periods: ['30 days'],
    })
    // @ts-expect-error: a trend needs an interval
    trend({
      name: 'a',
      label: 'A',
      model: Invoice,
      aggregate: count(),
      dateField: 'issued_on',
      periods: ['7d'],
    })
    trend({
      name: 'a',
      label: 'A',
      model: Invoice,
      aggregate: count(),
      dateField: 'issued_on',
      // @ts-expect-error: an unknown interval
      interval: 'minute',
      periods: ['7d'],
    })
    // @ts-expect-error: a table needs groupBy
    table({ name: 'a', label: 'A', model: Invoice, aggregate: count() })
    // @ts-expect-error: sum needs a field
    stat({ name: 'a', label: 'A', model: Invoice, aggregate: { fn: 'sum' } })
    // @ts-expect-error: an unknown aggregate function
    stat({ name: 'a', label: 'A', model: Invoice, aggregate: { fn: 'median', field: 'total' } })
    // @ts-expect-error: a dashboard needs a permission (deny by default)
    defineDashboard({ name: 'd', label: 'D', widgets: [] })
    // @ts-expect-error: a permission must be `<resource>.<action>` or '*'
    defineDashboard({ name: 'd', label: 'D', permission: 'sales', widgets: [] })
  })

  test('widget data is a discriminated union', () => {
    const narrow = (data: WidgetData) => (data.kind === 'trend' ? data.points : [])
    expectTypeOf(narrow).returns.toEqualTypeOf<
      readonly { readonly start: string; readonly value: number | null }[]
    >()
  })

  test('a trend draws as a line or bars; the layout says how (RFC-0016)', () => {
    const base = {
      name: 'daily',
      label: 'Daily',
      model: Invoice,
      aggregate: count(),
      dateField: 'issued_on',
      interval: 'day',
      periods: ['7d'],
    } as const
    expectTypeOf(trend({ ...base, chart: 'bar' }).display).toEqualTypeOf<
      'stat' | 'line' | 'bar' | 'table'
    >()
    // @ts-expect-error: only line or bar
    trend({ ...base, chart: 'pie' })
  })
})
