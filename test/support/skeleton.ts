/**
 * The skeleton's own `app/models/user.ts` and `app/policies/user.policy.ts`, copied byte for byte
 * from strutvane-skeleton `template/` (main, 2026-12-12), so the installer is tested against the
 * files a real app starts with. Older skeletons (0.2/0.3) differ only in the policy's comments.
 */

/** `app/models/user.ts` as the skeleton writes it. */
export const SKELETON_USER_MODEL = `import { Model } from '@strutvane/framework/database'

/**
 * The \`users\` table. Its columns come from the migrations (\`node strut migrate\` regenerates the
 * types in .strutvane/types), so they are never repeated here. Add relations, scopes and
 * accessors in the class.
 */
export class User extends Model('users', {
  // The columns a request may set with User.create(…) / fill(…). Everything else is refused.
  fillable: ['name', 'email'],
  // Never serialised into API responses or logs.
  hidden: ['password', 'remember_token'],
}) {}
`

/** `app/policies/user.policy.ts` as the skeleton writes it: own record only, no `viewAny`. */
export const SKELETON_USER_POLICY = `// Who may do what with users. Found by name: the User model uses app/policies/user.policy.ts.
//
// One policy style for the whole app: a class with Laravel's methods (viewAny, view, create,
// update, delete, before), checked by the framework's gate and ResourceController. It is what
// \`node strut make:migration\` writes for every new table, and @strutvane/auth loads next to it
// (auth's own \`definePolicy\` rules, compiled to SQL, can sit in this folder too).
//
// Deny by default: a missing method refuses, so this policy only lets people see their own
// record. Changing a user (email, verification, password) goes through the sign-in flows of
// @strutvane/auth, which re-verify.
import type { AuthUser } from '@strutvane/framework'
import type { User } from '../models/user.ts'

export default class UserPolicy {
  view(actor: AuthUser | null, user: User): boolean {
    return actor !== null && String(actor.id) === String(user.id)
  }
}
`
