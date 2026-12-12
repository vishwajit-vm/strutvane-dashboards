/**
 * The one edit the installer makes to the skeleton's `app/policies/user.policy.ts`, so the example
 * "overview" dashboard (user counts) shows its widgets to admins.
 *
 * Why it is needed: a widget answers only what the model's own list would (`./server/policy.ts`),
 * and the skeleton's `UserPolicy` has a `view` (own record only) and nothing else. With no
 * `viewAny` and no admin `before`, deny-by-default refuses *everyone*, admins included, so the
 * example dashboard was empty and its widget URLs answered 404 (acceptance run 2026-12-12, J-03).
 *
 * What it adds, and nothing more: admins may list and view users (`viewAny`, `view`), and
 * `viewScope` says the same rule as a query (admins: every row; anyone else: only their own row,
 * which is what `view` already allowed). Nobody else gains anything, and no write ability is added.
 *
 * Like `./patch.ts`, the edit is text-level, idempotent, reversible and refused on an unknown
 * shape: only the skeleton's exact import line and class are replaced (its comments stay), and
 * {@link unpatchUserPolicy} restores them only while the added block is unchanged. A policy the
 * developer has written is never touched; the installer prints what to add instead.
 *
 * @module
 */

/** Where the skeleton keeps the User policy, relative to the project root. */
export const USER_POLICY_PATH = 'app/policies/user.policy.ts'

const SKELETON_IMPORT = "import type { AuthUser } from '@strutvane/framework'"
const PATCHED_IMPORT = "import { type AuthUser, hasAdminRole } from '@strutvane/framework'"

const SKELETON_CLASS = `export default class UserPolicy {
  view(actor: AuthUser | null, user: User): boolean {
    return actor !== null && String(actor.id) === String(user.id)
  }
}`

const PATCHED_CLASS = `export default class UserPolicy {
  // Added by @strutvane/dashboards so admins see user counts on dashboards (the example
  // "overview"): admins may list and view every user; everyone else still sees only themselves.
  // \`node strut remove dashboards\` takes this back out while it is unchanged.
  viewAny(actor: AuthUser | null): boolean {
    return hasAdminRole(actor)
  }

  view(actor: AuthUser | null, user: User): boolean {
    return hasAdminRole(actor) || (actor !== null && String(actor.id) === String(user.id))
  }

  viewScope(actor: AuthUser | null): boolean | { column: string; equals: number }[] {
    if (hasAdminRole(actor)) return true
    const id = Number(actor?.id)
    return Number.isSafeInteger(id) ? [{ column: 'id', equals: id }] : false
  }
}`

/** What {@link patchUserPolicy} found. */
export type UserPolicyPatch =
  /** The skeleton's policy: here it is with the admin rules added. */
  | { readonly kind: 'patched'; readonly source: string }
  /** Already has the admin rules (installed before): nothing to do. */
  | { readonly kind: 'unchanged' }
  /** A policy the developer wrote: never edited. */
  | { readonly kind: 'unknown' }

/** One occurrence exactly, or the shape is not the skeleton's. */
function replaceOnce(source: string, from: string, to: string): string | undefined {
  const at = source.indexOf(from)
  if (at === -1 || source.indexOf(from, at + 1) !== -1) return undefined
  return `${source.slice(0, at)}${to}${source.slice(at + from.length)}`
}

/** CRLF files (a Windows checkout) are compared and edited as LF; the staged write restores CRLF. */
const lf = (source: string): string => source.replace(/\r\n/g, '\n')

/**
 * Add the admin rules to the skeleton's `UserPolicy`.
 *
 * @example
 * const result = patchUserPolicy(await ctx.fs.read(USER_POLICY_PATH))
 * if (result.kind === 'patched') await ctx.fs.write(USER_POLICY_PATH, result.source, { overwrite: true })
 */
export function patchUserPolicy(source: string): UserPolicyPatch {
  const text = lf(source)
  if (text.includes(PATCHED_CLASS) && text.includes(PATCHED_IMPORT)) return { kind: 'unchanged' }
  const imported = replaceOnce(text, SKELETON_IMPORT, PATCHED_IMPORT)
  const patched =
    imported === undefined ? undefined : replaceOnce(imported, SKELETON_CLASS, PATCHED_CLASS)
  return patched === undefined ? { kind: 'unknown' } : { kind: 'patched', source: patched }
}

/**
 * Undo {@link patchUserPolicy}: the skeleton's policy again, or `undefined` when the added block
 * is not there exactly as the installer wrote it (edited since: then it is the developer's).
 *
 * @example
 * const restored = unpatchUserPolicy(await ctx.fs.read(USER_POLICY_PATH))
 */
export function unpatchUserPolicy(source: string): string | undefined {
  const text = lf(source)
  const unclassed = replaceOnce(text, PATCHED_CLASS, SKELETON_CLASS)
  return unclassed === undefined
    ? undefined
    : replaceOnce(unclassed, PATCHED_IMPORT, SKELETON_IMPORT)
}

/**
 * Does this policy look like it lets someone list users (a `viewAny` or a `before`)? Only used to
 * decide whether to print the manual step; it never grants anything.
 *
 * @example
 * mayListUsers('export default class UserPolicy { viewAny() { return true } }') // true
 */
export function mayListUsers(source: string): boolean {
  return /\b(viewAny|before)\s*\(/.test(source)
}
