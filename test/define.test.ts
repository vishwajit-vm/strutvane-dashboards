/** Definition-time and resolution-time checks: every mistake fails loudly, naming the fix. */

import type { Connection } from '@strutvane/framework/database'
import { ModelBase } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { asModel, uniqueColumns, widgetColumns } from '../src/server/columns.ts'
import {
  avg,
  checkDashboards,
  count,
  DashboardsDefinitionError,
  defineDashboard,
  max,
  min,
  resolveWidget,
  stat,
  sum,
  table,
  trend,
  widgetSource,
} from '../src/server/define.ts'
import { Invoice, openEngine, Post } from './support/fixture.ts'

const base = { name: 'w', label: 'W', model: Invoice, aggregate: count() } as const

function fails(fn: () => unknown, message: RegExp): void {
  expect(fn).toThrow(DashboardsDefinitionError)
  expect(fn).toThrow(message)
}

describe('widgets', () => {
  test('aggregate helpers', () => {
    expect([count(), sum('a'), avg('a'), min('a'), max('a')]).toEqual([
      { fn: 'count' },
      { fn: 'sum', field: 'a' },
      { fn: 'avg', field: 'a' },
      { fn: 'min', field: 'a' },
      { fn: 'max', field: 'a' },
    ])
  })

  test('defaults: spans, formats, periods, limits', () => {
    expect(stat(base)).toMatchObject({
      kind: 'stat',
      span: 3,
      format: 'number',
      periods: [],
      resource: 'invoice',
    })
    expect(stat({ ...base, dateField: 'issued_on' }).periods).toEqual(['30d'])
    expect(table({ ...base, groupBy: 'status' })).toMatchObject({ span: 6, limit: 10, periods: [] })
    expect(table({ ...base, groupBy: 'status', dateField: 'issued_on' }).periods).toEqual(['30d'])
    expect(stat({ ...base, resource: 'billing' }).resource).toBe('billing')
    expect(Object.isFrozen(stat(base))).toBe(true)
  })

  test('names, labels and resources are checked', () => {
    fails(() => stat({ ...base, name: 'Bad Name' }), /name must be lowercase/)
    fails(() => stat({ ...base, label: '' }), /label must be a non-empty string/)
    fails(() => stat({ ...base, description: 'x'.repeat(501) }), /description/)
    fails(() => stat({ ...base, resource: 'no spaces' }), /resource/)
    fails(() => stat({ ...base, span: 13 }), /span must be a whole number from 1 to 12/)
    fails(() => stat({ ...base, format: 'html' as 'number' }), /format/)
  })

  test('a model must be a real framework model', () => {
    const fake = { name: 'Fake', prototype: {}, table: 'invoices' }
    expect(() => stat({ ...base, model: fake })).toThrow(/is not a Strutvane model/)
    expect(asModel(Invoice)).toBe(Invoice)
    expect(asModel(ModelBase as unknown as typeof Invoice)).toBeDefined()
  })

  test('aggregates are checked at runtime too (for untyped callers)', () => {
    fails(() => stat({ ...base, aggregate: { fn: 'median' } as never }), /aggregate must be/)
    fails(() => stat({ ...base, aggregate: { fn: 'sum', field: '' } as never }), /sum\(\) field/)
    fails(() => stat({ ...base, aggregate: null as never }), /aggregate must be/)
  })

  test('periods: valid, unique, at most twelve, and only with a dateField', () => {
    fails(() => stat({ ...base, periods: ['30d'] }), /need a dateField/)
    fails(() => stat({ ...base, compare: true }), /need a dateField/)
    fails(() => stat({ ...base, dateField: 'issued_on', periods: [] }), /periods must list 1 to 12/)
    fails(
      () => stat({ ...base, dateField: 'issued_on', periods: ['30x' as '30d'] }),
      /is not a period/,
    )
    fails(() => stat({ ...base, dateField: 'issued_on', periods: ['7d', '7d'] }), /listed twice/)
    fails(() => stat({ ...base, dateField: '' as 'issued_on' }), /dateField must be a column name/)
    fails(() => table({ ...base, groupBy: 'status', periods: ['7d'] }), /periods need a dateField/)
    fails(() => table({ ...base, groupBy: '' as 'status' }), /groupBy must be a column name/)
    fails(() => table({ ...base, groupBy: 'status', limit: 101 }), /limit/)
  })

  test('trends: interval, coverage and the bucket bound', () => {
    const t = { ...base, dateField: 'issued_on', interval: 'day', periods: ['30d'] } as const
    expect(trend(t)).toMatchObject({ kind: 'trend', interval: 'day', span: 6 })
    fails(() => trend({ ...t, interval: 'minute' as 'day' }), /interval must be/)
    fails(() => trend({ ...t, periods: ['12h'] }), /shorter than one day/)
    fails(() => trend({ ...t, interval: 'hour', periods: ['30d'] }), /more than 400 buckets/)
    fails(() => trend({ ...t, dateField: '' as 'issued_on' }), /dateField must be a column name/)
  })
})

describe('dashboards', () => {
  const widget = stat(base)
  test('a valid dashboard is frozen with defaults', () => {
    const d = defineDashboard({
      name: 'sales',
      label: 'Sales',
      permission: 'dashboards.sales',
      widgets: [widget],
    })
    expect(d).toMatchObject({ icon: 'layout-dashboard', order: 100, description: null })
    expect(Object.isFrozen(d.widgets)).toBe(true)
  })

  test('mistakes are refused', () => {
    const ok = {
      name: 'sales',
      label: 'Sales',
      permission: 'dashboards.sales',
      widgets: [widget],
    } as const
    fails(() => defineDashboard({ ...ok, name: '../etc' }), /name must be lowercase/)
    fails(
      () => defineDashboard({ ...ok, permission: 'sales' as 'a.b' }),
      /permission must look like/,
    )
    fails(() => defineDashboard({ ...ok, widgets: [widget, widget] }), /two widgets are named "w"/)
    fails(
      () => defineDashboard({ ...ok, widgets: Array.from({ length: 51 }, () => widget) }),
      /at most 50/,
    )
    fails(() => defineDashboard({ ...ok, order: 1.5 }), /order/)
    fails(() => defineDashboard({ ...ok, icon: '' }), /icon/)
    fails(() => defineDashboard({ ...ok, description: '' }), /description/)
    expect(defineDashboard({ ...ok, permission: '*' }).permission).toBe('*')
  })

  test('dashboard names are unique within an app', () => {
    const d = defineDashboard({
      name: 'sales',
      label: 'Sales',
      permission: 'dashboards.sales',
      widgets: [],
    })
    expect(() => checkDashboards([d])).not.toThrow()
    fails(() => checkDashboards([d, d]), /Two dashboards are named "sales"/)
  })
})

describe('resolution against the schema', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })

  test('usable columns exclude ids, tenancy, soft deletes, hidden, secret and free text', () => {
    const names = [...widgetColumns(asModel(Invoice)).keys()]
    expect(names).toEqual([
      'customer_id',
      'owner_id',
      'status',
      'paid',
      'total',
      'discount',
      'quantity',
      'country',
      'issued_on',
      'sent_at',
      'created_at',
      'updated_at',
    ])
  })

  test('columns resolve with their roles, and the result is memoised', () => {
    const w = table({ ...base, aggregate: sum('total'), groupBy: 'status', dateField: 'issued_on' })
    const resolved = resolveWidget(w)
    expect(resolved.field).toMatchObject({ name: 'total', role: 'numeric', scale: 2 })
    expect(resolved.dateField?.role).toBe('date')
    expect(resolved.groupBy?.role).toBe('category')
    expect(resolved.columns).toEqual(['total', 'issued_on', 'status'])
    expect(resolveWidget(w)).toBe(resolved)
    expect(resolveWidget(stat(base)).columns).toEqual([])
  })

  test('a unique column is never a group: one row per record would list every value', () => {
    const byEmail = table({ ...base, model: Post, groupBy: 'email' })
    expect(() => resolveWidget(byEmail)).toThrow(DashboardsDefinitionError)
    expect(() => resolveWidget(byEmail)).toThrow(
      /widget "w": "email" is unique in posts, so every group would be one record/,
    )
    // The same column is fine where uniqueness doesn't matter, and a repeating string groups.
    expect(resolveWidget(table({ ...base, model: Post, groupBy: 'name' })).groupBy?.name).toBe(
      'name',
    )
    expect(uniqueColumns(asModel(Post))).toEqual(new Set(['email']))
    expect(uniqueColumns(asModel(Invoice))).toEqual(new Set())
  })

  test('every widget knows where it was defined (for the boot report)', () => {
    const here = /^test\/define\.test\.ts:\d+:\d+$/
    expect(widgetSource(stat(base))).toMatch(here)
    expect(
      widgetSource(trend({ ...base, dateField: 'issued_on', interval: 'day', periods: ['7d'] })),
    ).toMatch(here)
    expect(widgetSource(table({ ...base, groupBy: 'status' }))).toMatch(here)
    const limit = Error.stackTraceLimit
    try {
      Error.stackTraceLimit = 0
      expect(widgetSource(stat(base))).toBeUndefined()
    } finally {
      Error.stackTraceLimit = limit
    }
  })

  test('a non-model is refused where the widget is defined, even with a resource', () => {
    const fake = { name: 'Fake', prototype: {}, table: 'invoices' }
    expect(() => stat({ ...base, model: fake, resource: 'invoice' })).toThrow(
      /is not a Strutvane model/,
    )
  })

  test('a wrong column names the usable ones', () => {
    const notNumeric = stat({ ...base, aggregate: sum('status') })
    expect(() => resolveWidget(notNumeric)).toThrow(
      /"status" is not a numeric column of invoices. Usable: owner_id, total, discount, quantity/,
    )
    expect(() => resolveWidget(stat({ ...base, dateField: 'status' }))).toThrow(
      /not a date or timestamp column/,
    )
    expect(() => resolveWidget(table({ ...base, groupBy: 'api_token' }))).toThrow(
      /Hidden, secret, id, tenant and long-text columns are never usable/,
    )
    expect(() => resolveWidget(table({ ...base, groupBy: 'notes' }))).toThrow(
      DashboardsDefinitionError,
    )
    // Long text says why; a hidden long-text column is never named as such (not even that it is text).
    expect(() => resolveWidget(table({ ...base, groupBy: 'notes' }))).toThrow(
      /"notes" is long text, which can't be summed, bucketed or grouped/,
    )
    expect(() => resolveWidget(stat({ ...base, aggregate: sum('notes') }))).toThrow(/long text/)
    expect(() => resolveWidget(table({ ...base, groupBy: 'internal_note' }))).not.toThrow(
      /long text/,
    )
    expect(() => resolveWidget(table({ ...base, groupBy: 'internal_note' }))).toThrow(
      DashboardsDefinitionError,
    )
  })
})
