/**
 * The error model of the dashboards endpoints: RFC 9457 problems with a stable lowercase
 * `snake_case` code and, for bad requests, every issue at once (RFC-0003). Messages come from the
 * catalog in `shared/messages.ts`.
 *
 * Responses never say *why* access was refused beyond 401/403, and an unknown dashboard and a
 * dashboard the actor may not open both answer 404 on the layout endpoint (no enumeration).
 *
 * @module
 */
import {
  PROBLEM_CONTENT_TYPE,
  type Problem,
  type ValidationIssue,
} from '@strutvane/framework/contracts'
import { DASHBOARDS_MESSAGES_EN, formatMessage, type MessageCatalog } from '../shared/messages.ts'

/** The problem codes the dashboards endpoints answer with. */
export type DashboardsProblemCode =
  | 'not_found'
  | 'forbidden'
  | 'unauthenticated'
  | 'validation_failed'
  | 'method_not_allowed'
  | 'payload_too_large'
  | 'rate_limited'
  | 'service_unavailable'
  | 'internal_error'

const STATUS: Readonly<Record<DashboardsProblemCode, number>> = Object.freeze({
  not_found: 404,
  forbidden: 403,
  unauthenticated: 401,
  validation_failed: 422,
  method_not_allowed: 405,
  payload_too_large: 422,
  rate_limited: 429,
  service_unavailable: 503,
  internal_error: 500,
})

const TITLES: Readonly<Record<DashboardsProblemCode, string>> = Object.freeze({
  not_found: 'Not found',
  forbidden: 'Forbidden',
  unauthenticated: 'Unauthenticated',
  validation_failed: 'Validation failed',
  method_not_allowed: 'Method not allowed',
  payload_too_large: 'Too many groups or records',
  rate_limited: 'Too many requests',
  service_unavailable: 'Service unavailable',
  internal_error: 'Internal error',
})

/** Every code, for exhaustiveness tests and docs. */
export const DASHBOARDS_PROBLEM_CODES: readonly DashboardsProblemCode[] = Object.freeze(
  Object.keys(STATUS) as DashboardsProblemCode[],
)

/**
 * A request the dashboards endpoint refuses, with what the client needs to know and nothing more.
 *
 * @example
 * throw new DashboardsProblem('validation_failed', [issue('period', 'dashboards.issue.period_not_allowed', { allowed: '7d' })])
 */
export class DashboardsProblem extends Error {
  override readonly name = 'DashboardsProblem'
  readonly code: DashboardsProblemCode
  readonly issues: readonly ValidationIssue[]
  /** For `rate_limited` / `service_unavailable`: seconds to wait, sent as `Retry-After`. */
  readonly retryAfter: number | undefined

  constructor(
    code: DashboardsProblemCode,
    issues: readonly ValidationIssue[] = [],
    options?: ErrorOptions & { readonly retryAfter?: number },
  ) {
    super(code, options)
    this.code = code
    this.issues = issues
    this.retryAfter = options?.retryAfter
  }

  /** The HTTP status for this problem. */
  get status(): number {
    return STATUS[this.code]
  }
}

/**
 * One validation issue, its message taken from the catalog; the code is the key's last segment.
 *
 * @example
 * issue('period', 'dashboards.issue.period_not_allowed', { allowed: '7d, 30d' })
 */
export function issue(
  field: string,
  key: string,
  params: Readonly<Record<string, string | number>> = {},
  catalog: MessageCatalog = DASHBOARDS_MESSAGES_EN,
): ValidationIssue {
  const code = key.slice(key.lastIndexOf('.') + 1)
  return {
    path: [field],
    field,
    code,
    params: { ...params },
    message: formatMessage(key, params, catalog),
  }
}

/**
 * The problem+json response. `Cache-Control: no-store` always: a 403 or 404 must never be served
 * from a shared cache to someone else.
 *
 * @example
 * return problemResponse(new DashboardsProblem('not_found'))
 */
export function problemResponse(
  problem: DashboardsProblem,
  catalog: MessageCatalog = DASHBOARDS_MESSAGES_EN,
): Response {
  // A null-prototype object: a field named like an Object.prototype member (`__proto__`,
  // `toString`) is just a key here, never an inherited property.
  const fieldErrors: Record<string, string[]> = Object.create(null) as Record<string, string[]>
  for (const item of problem.issues) {
    const list = Object.hasOwn(fieldErrors, item.field) ? (fieldErrors[item.field] ?? []) : []
    list.push(item.message)
    fieldErrors[item.field] = list
  }
  const body: Problem = {
    type: 'about:blank',
    title: TITLES[problem.code],
    status: problem.status,
    code: problem.code,
    detail: formatMessage(`dashboards.problem.${problem.code}`, {}, catalog),
    ...(problem.issues.length === 0 ? {} : { issues: problem.issues, fieldErrors }),
  }
  const headers = new Headers({
    'content-type': PROBLEM_CONTENT_TYPE,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  if (problem.code === 'method_not_allowed') headers.set('allow', 'GET')
  if (problem.retryAfter !== undefined) headers.set('retry-after', String(problem.retryAfter))
  return new Response(JSON.stringify(body), { status: problem.status, headers })
}
