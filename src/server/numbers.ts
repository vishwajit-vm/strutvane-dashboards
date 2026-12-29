/**
 * Exact aggregation of database numbers.
 *
 * Why not plain `+`: decimal columns come back as strings (`'10.10'`) and money must add up to
 * the cent; `0.1 + 0.2` in floating point doesn't. Integer and decimal columns are summed as
 * scaled `bigint`s (value × 10^scale), so a sum is exact at any size; `double` columns are summed
 * as floats, which is what the column promises anyway.
 *
 * @module
 */

/**
 * Partial aggregates of one group, as `aggregate()` returns them (see {@link Accumulator.fromPartial}).
 *
 * @example
 * const partial: AccumulatorPartial = { rows: 4, count: 3, sum: '120.50' }
 */
export interface AccumulatorPartial {
  /** Rows in the group, including rows whose value is NULL (`count()`). */
  readonly rows: number
  /** Non-NULL values (`count(field)`). */
  readonly count: number
  /** `sum(field)`: exact decimal text, a whole number, or a double; NULL when there are no values. */
  readonly sum?: unknown
  /** `min(field)`, or NULL. */
  readonly min?: unknown
  /** `max(field)`, or NULL. */
  readonly max?: unknown
}

/**
 * Accumulates one column's values for count/sum/avg/min/max. NULLs (and values that aren't
 * numbers) are skipped, as SQL aggregates do.
 *
 * @example
 * const acc = new Accumulator(2, false)
 * acc.add('10.10'); acc.add('0.20')
 * acc.sum() // 10.3
 */
export class Accumulator {
  /** Rows seen, NULLs included (`count` counts rows). */
  rows = 0
  /** Non-NULL values seen. */
  count = 0
  readonly #scale: number
  readonly #float: boolean
  #exact = 0n
  #floatSum = 0
  #min: number | undefined
  #max: number | undefined

  /**
   * @param scale digits after the decimal point (0 for integers)
   * @param float the column is a `double`: sum in floating point
   */
  constructor(scale: number, float: boolean) {
    this.#scale = scale
    this.#float = float
  }

  /**
   * An accumulator from partial aggregates the database computed for one group (`aggregate()`):
   * the row count, the non-NULL count, and the sum, smallest and largest value when asked for.
   * Each value is converted exactly as {@link Accumulator.add} converts a row's value (exact
   * scaled sum for integers and decimals, floating point for doubles), so a result built from SQL
   * equals the result built from the same rows. A value in any other format is a framework bug:
   * refused (fail closed), never read as 0.
   *
   * @example
   * resultOf('avg', Accumulator.fromPartial(2, false, { rows: 3, count: 2, sum: '3.75' })) // 1.875
   */
  static fromPartial(scale: number, float: boolean, partial: AccumulatorPartial): Accumulator {
    const acc = new Accumulator(scale, float)
    acc.rows = partial.rows
    acc.count = partial.count
    const sum = parsePartial(partial.sum)
    if (sum !== undefined) {
      if (float) acc.#floatSum = sum
      else acc.#exact = toScaled(partial.sum, sum, scale)
    }
    for (const extreme of [partial.min, partial.max]) {
      const number = parsePartial(extreme)
      if (number !== undefined) acc.#extend(number)
    }
    return acc
  }

  /** Add one row's value (`null` / `undefined` counts the row only). */
  add(value: unknown): void {
    this.rows += 1
    const number = toNumber(value)
    if (number === undefined) return
    this.count += 1
    if (this.#float) this.#floatSum += number
    else this.#exact += toScaled(value, number, this.#scale)
    this.#extend(number)
  }

  /**
   * Fold another accumulator in (two database groups that read as one key: equal values the
   * database stored differently).
   */
  merge(other: Accumulator): void {
    this.rows += other.rows
    this.count += other.count
    this.#exact += other.#exact
    this.#floatSum += other.#floatSum
    if (other.#min !== undefined) this.#extend(other.#min)
    if (other.#max !== undefined) this.#extend(other.#max)
  }

  /** Widen the extremes to include `number`. */
  #extend(number: number): void {
    if (this.#min === undefined || number < this.#min) this.#min = number
    if (this.#max === undefined || number > this.#max) this.#max = number
  }

  /** The sum, or `null` when no value was seen. */
  sum(): number | null {
    if (this.count === 0) return null
    return this.#float ? this.#floatSum : scaledToNumber(this.#exact, this.#scale)
  }

  /** The average of the non-NULL values, or `null` when there were none. */
  avg(): number | null {
    const total = this.sum()
    return total === null ? null : total / this.count
  }

  min(): number | null {
    return this.#min ?? null
  }

  max(): number | null {
    return this.#max ?? null
  }
}

/** A database value as a finite number, or `undefined` for NULL and non-numbers. */
export function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value)
  return undefined
}

/** A partial value as a number; `undefined` for NULL; anything unreadable is refused. */
function parsePartial(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined
  const number = toNumber(value)
  if (number === undefined)
    throw new TypeError('The database returned a widget aggregate in an unexpected format.')
  return number
}

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/

/** The value × 10^scale as a bigint, from its exact text when there is one. */
function toScaled(value: unknown, number: number, scale: number): bigint {
  if (typeof value === 'bigint') return value * 10n ** BigInt(scale)
  const text = typeof value === 'string' ? value.trim() : number.toFixed(scale)
  const match = DECIMAL.exec(text)
  if (match === null) return BigInt(Math.round(number * 10 ** scale))
  const [, sign = '', whole = '0', fraction = ''] = match
  const digits = `${whole}${fraction.padEnd(scale, '0').slice(0, scale)}`
  const scaled = BigInt(digits)
  return sign === '-' ? -scaled : scaled
}

function scaledToNumber(value: bigint, scale: number): number {
  if (scale === 0) return Number(value)
  const negative = value < 0n
  const digits = (negative ? -value : value).toString().padStart(scale + 1, '0')
  const text = `${digits.slice(0, -scale)}.${digits.slice(-scale)}`
  return Number(negative ? `-${text}` : text)
}

/**
 * The value an accumulator gives for `fn`. A `count` is rows; an empty `sum` is 0 (nothing
 * summed), while an empty avg/min/max is `null` (there is no such value).
 *
 * @example
 * resultOf('sum', acc)
 */
export function resultOf(
  fn: 'count' | 'sum' | 'avg' | 'min' | 'max',
  acc: Accumulator,
): number | null {
  switch (fn) {
    case 'count':
      return acc.rows
    case 'sum':
      return acc.sum() ?? 0
    case 'avg':
      return acc.avg()
    case 'min':
      return acc.min()
    case 'max':
      return acc.max()
  }
}
