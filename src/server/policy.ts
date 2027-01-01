/**
 * Widget access through the app's **class policies**, the same source the framework's CRUD API
 * (`ResourceController`) authorizes with, so a dashboard never answers more than the model's own
 * list endpoint would:
 * - **`viewAny`** must be allowed (`allows(policy, 'viewAny', user)`, deny by default);
 * - the policy's **list scope** (`before` → `viewScope` → a record-less `view`) is ANDed into
 *   every aggregate query, as `index` ANDs it into every page;
 * - the policy's **readable fields** bound which columns a widget may aggregate, group or bucket by;
 * - a `view(user, record)` that reads the record is also asked **per row** wherever rows are read
 *   (`index` filters each page the same way); see the engine for how counts honour it.
 *
 * The model's policy comes from the registry (`PolicyRegistryToken`: explicit, then discovered in
 * `app/policies`). A model without one falls back to **admins only**, exactly like a generated
 * resource controller (blueprint §5: "generated policies allow only the admin role until you edit
 * them").
 *
 * Why the list-scope and readable-field rules are re-stated here instead of imported: the
 * framework (0.4.1 and 0.5.0) doesn't export `listScope` / `readableFieldsFor` (RFC "Framework
 * gaps" 9). The rules below
 * follow the framework's semantics and fail closed in the same places: a malformed `viewScope`,
 * a `view` that reads the record with no `viewScope`, or malformed `readableFields` throw, and the
 * handler answers 500 (logged), never "allowed".
 *
 * **Policy results: only a literal `true` admits**, as in the framework's gate (`allows()`):
 * `before()` answering `true` reads every row, `undefined` falls through to `viewScope` / `view`,
 * and anything else (`false`, `null`, a string, an object, a number, a promise from an async
 * `before`) is "no rows". A truthiness test would turn any non-empty answer into "every row".
 *
 * @module
 */
import { allows, hasAdminRole, type Policy } from '@strutvane/framework'
import type { Actor, QueryFilter } from '@strutvane/framework/contracts'

/**
 * Where the model's policy comes from: the framework's `PolicyRegistry` satisfies it.
 *
 * @example
 * const policies: DashboardsPolicies = app.make(PolicyRegistryToken)
 */
export interface DashboardsPolicies {
  discover(model: { readonly name: string }): Promise<Policy<unknown> | undefined>
}

/**
 * The policy of a model that has none: admins only, as the framework's generated controllers.
 *
 * @example
 * await allows(ADMIN_ONLY_POLICY, 'viewAny', member) // false
 */
export const ADMIN_ONLY_POLICY: Policy<unknown> = Object.freeze({
  before: (user: Actor | null): boolean => hasAdminRole(user),
})

/** What the class policy lets one actor see of one model. */
export interface PolicyAccess {
  /** The list scope as a row filter (`{ op: 'true' }` for every row). */
  readonly filter: QueryFilter
  /** The fields the actor may read, or `undefined` for every field. */
  readonly readable: ReadonlySet<string> | undefined
  /** A per-row check when the policy's `view` reads the record; `undefined` otherwise. */
  readonly view: ((row: object) => Promise<boolean>) | undefined
}

const TRUE: QueryFilter = Object.freeze({ op: 'true' })
const FALSE: QueryFilter = Object.freeze({ op: 'false' })

/**
 * The class-policy access of `actor` to `model`, or `undefined` when `viewAny` is refused.
 *
 * @example
 * const access = await policyAccess(registry, Invoice, actor)
 */
export async function policyAccess(
  policies: DashboardsPolicies,
  model: { readonly name: string },
  actor: Actor,
): Promise<PolicyAccess | undefined> {
  const policy = (await policies.discover(model)) ?? ADMIN_ONLY_POLICY
  if (!(await allows(policy, 'viewAny', actor))) return undefined
  // `unknown`, not the declared `boolean | undefined`: a JavaScript policy, an `any`-typed one or an
  // async `before` can answer anything, so every use below compares with a literal.
  const early: unknown = policy.before?.(actor, 'view')
  // A promise is a refusal (below), never awaited: mark its rejection handled so a failing async
  // `before` can't bring the process down under `--unhandled-rejections=strict`.
  if (isThenable(early)) early.then(undefined, () => undefined)
  const filter = await scopeFilter(policy, actor, early)
  const readable = await readableFields(policy, actor, early)
  // `before` decides `view` for every row when it answers; otherwise a record-reading `view`
  // (guaranteed to have a `viewScope` by now) is asked per row as well.
  const view =
    early === undefined && readsRecord(policy)
      ? (row: object): Promise<boolean> => allows(policy, 'view', actor, row)
      : undefined
  return { filter, readable, view }
}

async function scopeFilter(
  policy: Policy<unknown>,
  actor: Actor,
  early: unknown,
): Promise<QueryFilter> {
  // `before()` answered: only a literal `true` is every row, as `allows()` and the framework's
  // list query decide it; `null`, a promise, a string or an object is a refusal (no rows).
  if (early !== undefined) return early === true ? TRUE : FALSE
  const name = policyName(policy)
  if (typeof policy.viewScope === 'function') {
    const scope: unknown = await policy.viewScope(actor)
    if (scope === true) return TRUE
    if (scope === false) return FALSE
    if (Array.isArray(scope))
      return { op: 'and', filters: scope.map((item) => constraintFilter(item, name)) }
    throw new TypeError(`${name}.viewScope() must return true, false or a list of constraints.`)
  }
  if (typeof policy.view !== 'function') return FALSE
  if (readsRecord(policy))
    throw new TypeError(
      `${name}.view() looks at the record but the policy has no viewScope(), so an aggregate can't be limited to the rows view() allows. Add viewScope(user).`,
    )
  try {
    return (await allows(policy, 'view', actor, recordProbe())) ? TRUE : FALSE
  } catch (error) {
    if (error instanceof RecordRead)
      throw new TypeError(
        `${name}.view() reads the record but the policy has no viewScope(). Add viewScope(user).`,
      )
    throw error
  }
}

async function readableFields(
  policy: Policy<unknown>,
  actor: Actor,
  early: unknown,
): Promise<ReadonlySet<string> | undefined> {
  if (early === true || typeof policy.readableFields !== 'function') return undefined
  const fields: unknown = await policy.readableFields(actor)
  if (fields === undefined) return undefined
  if (Array.isArray(fields) && fields.every((field) => typeof field === 'string'))
    return new Set(fields)
  throw new TypeError(
    `${policyName(policy)}.readableFields() must return a list of field names, or undefined.`,
  )
}

/**
 * A policy constraint (`{ column, equals }` / `{ anyOf }`) as a contracts filter, so it binds
 * through `wherePolicy` like every other row filter (NULL-safe, columns checked by the ORM).
 * `anyOf: []` is FALSE, as the framework's own "no rows" constraint.
 */
function constraintFilter(value: unknown, name: string): QueryFilter {
  if (typeof value === 'object' && value !== null) {
    if ('anyOf' in value) {
      const members: unknown = value.anyOf
      if (Array.isArray(members))
        return { op: 'or', filters: members.map((member) => constraintFilter(member, name)) }
    } else if ('column' in value && 'equals' in value && typeof value.column === 'string') {
      const equals: unknown = value.equals
      if (equals === null) return { op: 'isNull', field: value.column }
      if (typeof equals === 'string' || typeof equals === 'number' || typeof equals === 'boolean')
        return { op: 'eq', field: value.column, value: equals }
    }
  }
  throw new TypeError(
    `${name}.viewScope() returned a malformed constraint (use { column, equals } or { anyOf: [...] }).`,
  )
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof Reflect.get(value, 'then') === 'function'
  )
}

function readsRecord(policy: Policy<unknown>): boolean {
  return typeof policy.view === 'function' && policy.view.length >= 2
}

function policyName(policy: Policy<unknown>): string {
  const ctor: unknown = Reflect.get(policy, 'constructor')
  const name = typeof ctor === 'function' ? ctor.name : ''
  return name === '' || name === 'Object' ? 'The policy' : name
}

/** Thrown by {@link recordProbe} when a record-less `view` reads the record anyway. */
class RecordRead extends Error {
  constructor() {
    super('view() read the record')
    this.name = 'RecordRead'
  }
}

/** A stand-in record that refuses every read, so a record-less `view` can't depend on a row. */
function recordProbe(): object {
  const refuse = (): never => {
    throw new RecordRead()
  }
  return new Proxy(Object.create(null) as object, {
    get: refuse,
    has: refuse,
    ownKeys: refuse,
    getOwnPropertyDescriptor: refuse,
  })
}
