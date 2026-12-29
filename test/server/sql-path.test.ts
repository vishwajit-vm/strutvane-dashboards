/**
 * The edges of the SQL aggregate path (framework 0.5 `aggregate()`):
 *
 * - **cancellation**: the request's signal reaches the builder (`withSignal`), and an aborted
 *   signal stops the computation with the framework's `QueryAbortedError`;
 * - **collation**: a string table on MySQL or MariaDB reads rows (their default collations merge
 *   `Ada`, `ada` and `Adá`); every other grouping, and every other dialect, is SQL;
 * - **partials**: `Accumulator.fromPartial` converts exactly like `add()`, `merge()` folds two
 *   groups, and a value in an unexpected format is refused.
 */
import {
  Builder,
  type Connection,
  QueryAbortedError,
  registerSchema,
  runWithTenant,
} from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { count, resolveWidget, stat, sum, table, trend } from '../../src/server/define.ts'
import { computeWidget, type EngineScope, groupsByCollation } from '../../src/server/engine.ts'
import { Accumulator } from '../../src/server/numbers.ts'
import {
  ENGINES,
  Invoice,
  NOW,
  openEngine,
  seedInvoices,
  snapshot,
  TENANT_A,
  USER,
} from '../support/fixture.ts'
import { call, makeHandler } from '../support/http.ts'

const OPEN: EngineScope = { actor: USER, filter: { op: 'true' }, maxRows: 1000, now: NOW }

describe.each(ENGINES)('cancellation (%s)', (engine) => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine(engine)
    await seedInvoices(TENANT_A, [
      { status: 'paid', total: '10.00', issued_on: '2026-11-18' },
      { status: 'sent', total: '5.00', issued_on: '2026-11-17' },
    ])
  })
  afterAll(async () => {
    await connection.close()
  })

  test('a signal aborted while the statement starts stops every widget kind (QueryAbortedError)', async () => {
    const widgets = [
      stat({ name: 'total', label: 'T', model: Invoice, aggregate: sum('total') }),
      trend({
        name: 'daily',
        label: 'D',
        model: Invoice,
        aggregate: count(),
        dateField: 'issued_on',
        interval: 'day',
        periods: ['7d'],
      }),
      table({
        name: 'status',
        label: 'S',
        model: Invoice,
        aggregate: sum('total'),
        groupBy: 'status',
      }),
    ]
    // An aborted signal whose own throwIfAborted() is silenced: the engine's early check passes,
    // so only the signal handed to the builder (withSignal) can stop the statement.
    const silenced = (): AbortSignal => {
      const controller = new AbortController()
      controller.abort()
      Object.defineProperty(controller.signal, 'throwIfAborted', { value: () => undefined })
      return controller.signal
    }
    const aggregate = vi.spyOn(Builder.prototype, 'aggregate')
    try {
      for (const widget of widgets) {
        const error = await runWithTenant(TENANT_A, () =>
          computeWidget('sales', resolveWidget(widget), widget.periods[0], {
            ...OPEN,
            signal: silenced(),
          }),
        ).catch((caught: unknown) => caught)
        expect(error, widget.name).toBeInstanceOf(QueryAbortedError)
      }
      expect(aggregate).toHaveBeenCalledTimes(widgets.length)
    } finally {
      aggregate.mockRestore()
    }
  })

  test('an already aborted request starts no statement', async () => {
    const controller = new AbortController()
    controller.abort()
    const widget = stat({ name: 'total', label: 'T', model: Invoice, aggregate: sum('total') })
    const error = await runWithTenant(TENANT_A, () =>
      computeWidget('sales', resolveWidget(widget), undefined, {
        ...OPEN,
        signal: controller.signal,
      }),
    ).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ name: 'AbortError' })
  })

  test("the handler passes the request's signal to the builder", async () => {
    const withSignal = vi.spyOn(Builder.prototype, 'withSignal')
    try {
      const answer = await call(makeHandler(), '/sales/widgets/by_status')
      expect(answer.status).toBe(200)
      expect(withSignal).toHaveBeenCalled()
      expect(withSignal.mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal)
    } finally {
      withSignal.mockRestore()
    }
  })
})

describe('groupsByCollation', () => {
  const tableOn = (groupBy: 'country' | 'status') =>
    resolveWidget(table({ name: groupBy, label: 'G', model: Invoice, aggregate: count(), groupBy }))
  function on(dialect: string, groupBy: 'country' | 'status'): boolean {
    const resolved = tableOn(groupBy)
    if (resolved.groupBy === undefined) throw new Error('no group column')
    const grouping = { kind: 'column', column: resolved.groupBy } as const
    const real = Invoice.connection.bind(Invoice)
    const connection = vi
      .spyOn(Invoice, 'connection')
      .mockReturnValue({ grammar: { dialect } } as unknown as ReturnType<typeof real>)
    try {
      return groupsByCollation(resolved, grouping)
    } finally {
      connection.mockRestore()
    }
  }

  test('only a string table on MySQL or MariaDB reads rows', () => {
    registerSchema(snapshot)
    expect(on('mysql', 'country')).toBe(true)
    expect(on('mariadb', 'country')).toBe(true)
    expect(on('postgres', 'country')).toBe(false)
    expect(on('sqlite', 'country')).toBe(false)
    expect(on('mysql', 'status')).toBe(false)
    expect(groupsByCollation(tableOn('country'), undefined)).toBe(false)
  })
})

describe('Accumulator partials', () => {
  test('fromPartial converts exactly like add()', () => {
    const fromRows = new Accumulator(2, false)
    for (const value of ['1.25', '2.50', null]) fromRows.add(value)
    const fromSql = Accumulator.fromPartial(2, false, {
      rows: 3,
      count: 2,
      sum: '3.75',
      min: '1.25',
      max: '2.50',
    })
    for (const read of ['sum', 'avg', 'min', 'max'] as const)
      expect(fromSql[read](), read).toBe(fromRows[read]())
    expect([fromSql.rows, fromSql.count]).toEqual([3, 2])
    const doubles = Accumulator.fromPartial(0, true, { rows: 2, count: 2, sum: 0.75 })
    expect(doubles.sum()).toBe(0.75)
    const big = Accumulator.fromPartial(0, false, { rows: 1, count: 1, sum: 12n })
    expect(big.sum()).toBe(12)
    const empty = Accumulator.fromPartial(2, false, { rows: 4, count: 0, sum: null, max: null })
    expect([empty.sum(), empty.max(), empty.rows]).toEqual([null, null, 4])
  })

  test('merge folds two groups into one', () => {
    const left = Accumulator.fromPartial(2, false, { rows: 2, count: 2, sum: '3.00', min: '1.00' })
    const right = Accumulator.fromPartial(2, false, { rows: 1, count: 1, sum: '0.50', min: '0.50' })
    left.merge(right)
    expect([left.rows, left.count, left.sum(), left.min()]).toEqual([3, 3, 3.5, 0.5])
    left.merge(new Accumulator(2, false))
    // An extreme widens both ends (only the one the widget asked for is ever read).
    expect([left.rows, left.sum(), left.min(), left.max()]).toEqual([3, 3.5, 0.5, 1])
    const withMax = new Accumulator(0, false)
    withMax.merge(Accumulator.fromPartial(0, false, { rows: 1, count: 1, max: 9 }))
    expect(withMax.max()).toBe(9)
  })

  test('a value in an unexpected format is refused, never read as 0', () => {
    for (const partial of [
      { rows: 1, count: 1, sum: 'not a number' },
      { rows: 1, count: 1, min: {} },
      { rows: 1, count: 1, max: [] },
    ])
      expect(() => Accumulator.fromPartial(2, false, partial)).toThrow(/unexpected format/)
  })
})
