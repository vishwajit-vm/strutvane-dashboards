/**
 * `@strutvane/dashboards/installer`: what `node strut add dashboards` runs (and, from framework
 * 0.5, `node strut install:dashboards`; declared as `strutvane.installer` in package.json,
 * blueprint §3.3). It installs dashboards completely, in one transaction the framework's devkit
 * previews (`--dry-run --diff`) and commits or rolls back:
 *
 * 1. `config/dashboards.ts`: the settings (kept if it exists: it is the app's).
 * 2. `config/index.ts`: lists it under the `dashboards` key, so `config('dashboards')` loads it.
 * 3. `.env` / `.env.example`: `DASHBOARDS_CACHE_TTL=60`.
 * 4. `app/dashboards/index.ts`: the app's dashboard list, empty, with a commented guide to a
 *    first dashboard on one of the app's own models (kept if it exists). It registers no widget on
 *    any model: a fresh app has only `User`, and the skeleton's `UserPolicy` lets nobody list users,
 *    so an example on it would be empty for everyone (acceptance J-03). Opening users to a dashboard
 *    is an authorization decision the developer makes in their own policy; the installer never
 *    edits `app/policies/*` and only explains how (in the file, the README and its last message).
 * 5. `app/providers/dashboards.provider.ts`: the provider with that list (kept if it exists).
 * 6. `bootstrap/providers.ts`: registers that provider (an older app with `strutvane.config.ts`
 *    gets it through the framework's config patcher instead).
 * 7. Prints the permissions dashboards check and a `config/auth.ts` team-role line that grants
 *    them (`install/grants.ts`): a team role's `*` doesn't cover them yet
 *    (vishwajit-vm/strutvane-auth#29).
 *
 * Nothing here hard-codes another package, install order never changes the result, and running it
 * twice changes nothing the second time. A file that doesn't look like the skeleton's is never
 * guessed at: the installer prints the line to add by hand instead.
 *
 * `uninstall` undoes everything install wrote, so the app still type-checks once the package is
 * gone (acceptance J-08): it reverses steps 2, 3 and 6, and deletes the files of steps 1, 4 and 5
 * while they are exactly as installed (by this version or by 0.1.0). A file the developer changed is kept (it may hold
 * their work); when it still imports `@strutvane/dashboards` the uninstaller names it and says it
 * will no longer compile.
 *
 * @module
 */
import {
  type DevkitInstallContext,
  type DevkitInstaller,
  defineInstaller,
} from '@strutvane/framework/devkit'
import { installGrantsMessage } from './install/grants.ts'
import {
  addConfigKey,
  addProvider,
  CONFIG_LOCAL,
  CONFIG_SPECIFIER,
  PROVIDER_LOCAL,
  PROVIDER_SPECIFIER,
  removeConfigKey,
  removeProvider,
} from './install/patch.ts'

/** Where the installer writes and edits files, relative to the project root. */
export const INSTALL_PATHS: {
  readonly config: string
  readonly configIndex: string
  readonly dashboards: string
  readonly provider: string
  readonly providers: string
  readonly legacyConfig: string
  /** Not read since 0.1.1 (the example no longer depends on `User`); kept for compatibility. */
  readonly userModel: string
} = Object.freeze({
  config: 'config/dashboards.ts',
  configIndex: 'config/index.ts',
  dashboards: 'app/dashboards/index.ts',
  provider: 'app/providers/dashboards.provider.ts',
  providers: 'bootstrap/providers.ts',
  legacyConfig: 'strutvane.config.ts',
  userModel: 'app/models/user.ts',
})

/** The `.env` keys the installer adds. */
export const ENV_KEYS: readonly string[] = Object.freeze(['DASHBOARDS_CACHE_TTL'])

/** The `config/dashboards.ts` the installer writes. */
export const CONFIG_TEMPLATE = `// Dashboards (@strutvane/dashboards): stat cards, trends and top-N tables, computed on the server.
// Your dashboards live in app/dashboards/; the JSON endpoints are under /api/_dashboards.
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  /** Serve the dashboard endpoints at all. */
  enabled: true,
  /** Where the JSON endpoints live. Letters, digits, /, _ and - only. */
  path: '/api/_dashboards',
  /** Add a sidebar entry per dashboard (shown to users with the dashboard's permission). */
  navigation: true,
  /** Cache each widget result this many seconds, per tenant, user and row filter. 0 turns it off. */
  cacheTtl: env.integer('DASHBOARDS_CACHE_TTL', 60),
  /** The most groups one table widget may have; above it the widget asks for a shorter period. */
  maxGroups: 10_000,
  /** The most rows a widget may read where rows are still read (see the dashboards README). */
  maxRows: 20_000,
  /** Widget requests one user may make per minute (false: no limit). */
  rateLimit: 120,
  /** Widget computations running at once in this process. */
  maxConcurrent: 4,
  /** Milliseconds before a slow widget answers 503. */
  timeoutMs: 10_000,
}))
`

/**
 * `app/dashboards/index.ts`: no dashboard yet, and a commented guide to a first one on one of the
 * app's own models. It compiles and boots as written (`test/example.test.ts`).
 */
export const DASHBOARDS_TEMPLATE = `// Your dashboards (@strutvane/dashboards), served as JSON under /api/_dashboards.
//
// Add one on one of your own models:
//   node strut make:dashboard content
// writes app/dashboards/content.ts and lists it below. By hand, for a Post model, it looks like:
//
//   import { count, type Dashboard, defineDashboard, stat, table, trend } from '@strutvane/dashboards/server'
//   import { Post } from '../models/post.ts'
//
//   const content: Dashboard = defineDashboard({
//     name: 'content',
//     label: 'Content',
//     permission: 'dashboards.content', // grant it to the roles that should see the dashboard
//     widgets: [
//       stat({ name: 'posts', label: 'Posts', model: Post, aggregate: count(),
//         dateField: 'created_at', periods: ['30d', '7d'], compare: true }),
//       trend({ name: 'per_day', label: 'Posts per day', model: Post, aggregate: count(),
//         dateField: 'created_at', interval: 'day', periods: ['30d'] }),
//       // A column whose values repeat (a status, a name), never a unique one (email) or long text:
//       table({ name: 'by_name', label: 'Posts by name', model: Post, aggregate: count(),
//         groupBy: 'name' }),
//     ],
//   })
//
// and then [content] in the list below. Columns are checked when the app starts: a widget that
// doesn't fit its model is switched off and logged with its file and line; the rest keep working.
//
// Who sees a widget: whoever the model's own policy lets list its rows (viewAny, and its
// viewScope limits the numbers), and who has the <model>.viewAny permission.
//
// Users: app/policies/user.policy.ts lets nobody list users, admins included, so a dashboard on
// User stays empty until you allow it there yourself: add viewAny(user) and viewScope(user)
// returning hasAdminRole(user), and let view() admit admins too (the README has the whole file).
// That rule then applies wherever the policy is checked: your own authorize()/allows() calls and
// any users API or screen you add.
import type { Dashboard } from '@strutvane/dashboards/server'

export const dashboards: readonly Dashboard[] = []
`

/**
 * The same file as {@link DASHBOARDS_TEMPLATE}. Until 0.1.0 an app without a `User` model got this
 * shorter file; every app now gets the one above. Kept so imports of it keep working.
 *
 * @deprecated Use {@link DASHBOARDS_TEMPLATE}.
 */
export const EMPTY_DASHBOARDS_TEMPLATE: string = DASHBOARDS_TEMPLATE

/**
 * The `app/dashboards/index.ts` files earlier versions wrote (0.1.0's two, then the guide of 0.1.1
 * to 0.2.0), so `node strut remove dashboards` also deletes them while unchanged in an app that
 * installed an older version and then upgraded.
 */
const PREVIOUS_INDEX_FILES: readonly string[] = [
  `// Your dashboards. Add one with: node strut make:dashboard <name>
// A dashboard needs its permission (e.g. dashboards.overview); each widget also needs what the
// model's own API needs: its policy's viewAny (whose list scope applies) and <model>.viewAny
// (e.g. user.viewAny), so the numbers match the list screens.
import { count, type Dashboard, defineDashboard, stat, trend } from '@strutvane/dashboards/server'
import { User } from '../models/user.ts'

const overview: Dashboard = defineDashboard({
  name: 'overview',
  label: 'Overview',
  permission: 'dashboards.overview',
  widgets: [
    stat({
      name: 'new_users',
      label: 'New users',
      model: User,
      aggregate: count(),
      dateField: 'created_at',
      periods: ['30d', '7d'],
      compare: true,
    }),
    trend({
      name: 'sign_ups',
      label: 'Sign-ups per day',
      model: User,
      aggregate: count(),
      dateField: 'created_at',
      interval: 'day',
      periods: ['30d'],
    }),
  ],
})

export const dashboards: readonly Dashboard[] = [overview]
`,
  `// Your dashboards. Add one with: node strut make:dashboard <name>
import type { Dashboard } from '@strutvane/dashboards/server'

export const dashboards: readonly Dashboard[] = []
`,
  `// Your dashboards (@strutvane/dashboards), served as JSON under /api/_dashboards.
//
// Add one on one of your own models:
//   node strut make:dashboard content
// writes app/dashboards/content.ts and lists it below. By hand, for a Post model, it looks like:
//
//   import { count, type Dashboard, defineDashboard, stat, trend } from '@strutvane/dashboards/server'
//   import { Post } from '../models/post.ts'
//
//   const content: Dashboard = defineDashboard({
//     name: 'content',
//     label: 'Content',
//     permission: 'dashboards.content', // grant it to the roles that should see the dashboard
//     widgets: [
//       stat({ name: 'posts', label: 'Posts', model: Post, aggregate: count(),
//         dateField: 'created_at', periods: ['30d', '7d'], compare: true }),
//       trend({ name: 'per_day', label: 'Posts per day', model: Post, aggregate: count(),
//         dateField: 'created_at', interval: 'day', periods: ['30d'] }),
//     ],
//   })
//
// and then [content] in the list below.
//
// Who sees a widget: whoever the model's own policy lets list its rows (viewAny, and its
// viewScope limits the numbers), and who has the <model>.viewAny permission.
//
// Users: app/policies/user.policy.ts lets nobody list users, admins included, so a dashboard on
// User stays empty until you allow it there yourself: add viewAny(user) and viewScope(user)
// returning hasAdminRole(user), and let view() admit admins too (the README has the whole file).
// That rule then applies wherever the policy is checked: your own authorize()/allows() calls and
// any users API or screen you add.
import type { Dashboard } from '@strutvane/dashboards/server'

export const dashboards: readonly Dashboard[] = []
`,
]

/**
 * The installer's last message: what to do next. Dashboards come from the app's own models, and a
 * dashboard on users needs a decision only the developer can make (their `UserPolicy`).
 */
export const NEXT_STEPS: string =
  "Dashboards are served under /api/_dashboards; there is none yet. Next: node strut make:dashboard <name> writes app/dashboards/<name>.ts on one of your own models and lists it in app/dashboards/index.ts; grant its permission (e.g. dashboards.<name>) to the roles that should see it. A widget shows only what the model's policy lets the user list. " +
  'For a dashboard on users: app/policies/user.policy.ts lets nobody list users, admins included, so add viewAny(user) and viewScope(user) there yourself, and let view() admit the same users (for example, admins; the dashboards README has the whole file). That rule then applies wherever the policy is checked (your own authorize()/allows() calls, and any users API or screen you add), not only to dashboards. The installer never edits your policies.'

/** `app/providers/dashboards.provider.ts`: the provider, with the app's dashboards. */
export const PROVIDER_TEMPLATE = `// The dashboards provider, with your dashboards (app/dashboards/index.ts).
// Settings are in config/dashboards.ts.
import { createDashboardsProvider } from '@strutvane/dashboards/provider'
import { dashboards } from '../dashboards/index.ts'

export default createDashboardsProvider({ dashboards })
`

async function readIfExists(ctx: DevkitInstallContext, path: string): Promise<string | undefined> {
  return (await ctx.fs.exists(path)) ? ctx.fs.read(path) : undefined
}

/** Write an app-owned file once; never overwrite the developer's version. */
async function writeOnce(ctx: DevkitInstallContext, path: string, content: string): Promise<void> {
  if (!(await ctx.fs.exists(path))) await ctx.fs.write(path, content)
}

async function registerConfig(ctx: DevkitInstallContext): Promise<void> {
  const source = await readIfExists(ctx, INSTALL_PATHS.configIndex)
  if (source === undefined) {
    ctx.log.warn(
      `${INSTALL_PATHS.configIndex} was not found, so dashboards use their defaults. To use ${INSTALL_PATHS.config}, import it as ${CONFIG_LOCAL} from '${CONFIG_SPECIFIER}' and add ${CONFIG_LOCAL} to your config files.`,
    )
    return
  }
  const edited = addConfigKey(source)
  if (edited === undefined) {
    ctx.log.warn(
      `${INSTALL_PATHS.configIndex} has an unexpected shape, so it was not changed. Add these two lines yourself: import ${CONFIG_LOCAL} from '${CONFIG_SPECIFIER}', and ${CONFIG_LOCAL} in the exported object.`,
    )
    return
  }
  if (edited !== source) await ctx.fs.write(INSTALL_PATHS.configIndex, edited, { overwrite: true })
}

async function registerProvider(ctx: DevkitInstallContext): Promise<void> {
  const source = await readIfExists(ctx, INSTALL_PATHS.providers)
  if (source !== undefined) {
    const edited = addProvider(source)
    if (edited === undefined) {
      ctx.log.warn(
        `${INSTALL_PATHS.providers} has an unexpected shape, so it was not changed. Add the provider yourself: import ${PROVIDER_LOCAL} from '${PROVIDER_SPECIFIER}', and ${PROVIDER_LOCAL} in the providers array.`,
      )
      return
    }
    if (edited !== source) await ctx.fs.write(INSTALL_PATHS.providers, edited, { overwrite: true })
    return
  }
  if (await ctx.fs.exists(INSTALL_PATHS.legacyConfig)) {
    await ctx.config.registerProvider('./app/providers/dashboards.provider.ts')
    return
  }
  ctx.log.warn(
    `Neither ${INSTALL_PATHS.providers} nor ${INSTALL_PATHS.legacyConfig} was found. Register the provider yourself: import ${PROVIDER_LOCAL} from '${PROVIDER_SPECIFIER}' and add it to your providers.`,
  )
}

async function unregisterProvider(ctx: DevkitInstallContext): Promise<void> {
  const source = await readIfExists(ctx, INSTALL_PATHS.providers)
  if (source !== undefined) {
    const edited = removeProvider(source)
    if (edited !== source) await ctx.fs.write(INSTALL_PATHS.providers, edited, { overwrite: true })
    return
  }
  if (await ctx.fs.exists(INSTALL_PATHS.legacyConfig))
    await ctx.config.unregisterProvider('./app/providers/dashboards.provider.ts')
}

/** Line endings don't make a file "changed": a Windows checkout may have turned LF into CRLF. */
const sameText = (a: string, b: string): boolean =>
  a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n')

/** Imports of this package, the reason a kept file stops compiling once it is uninstalled. */
const IMPORTS_DASHBOARDS = /from\s+['"]@strutvane\/dashboards(?:\/[^'"]*)?['"]/

/** Relative `./x.ts` imports of `app/dashboards/index.ts`: the dashboards `make:dashboard` wrote. */
function listedDashboards(index: string): string[] {
  const files: string[] = []
  for (const match of index.matchAll(/from\s+['"]\.\/([\w-]+\.ts)['"]/g))
    if (match[1] !== undefined) files.push(`app/dashboards/${match[1]}`)
  return files
}

/**
 * Delete the files install wrote while they are exactly as written (steps 1, 4, 5), and name every
 * kept file that still imports this package: once `node strut remove` uninstalls it, those no
 * longer compile, and only the developer can say whether their work in them should go.
 */
async function removeInstalledFiles(ctx: DevkitInstallContext): Promise<void> {
  const owned: readonly (readonly [string, readonly string[]])[] = [
    [INSTALL_PATHS.config, [CONFIG_TEMPLATE]],
    [INSTALL_PATHS.dashboards, [DASHBOARDS_TEMPLATE, ...PREVIOUS_INDEX_FILES]],
    [INSTALL_PATHS.provider, [PROVIDER_TEMPLATE]],
  ]
  const kept: string[] = []
  for (const [path, templates] of owned) {
    const source = await readIfExists(ctx, path)
    if (source === undefined) continue
    if (templates.some((template) => sameText(source, template))) await ctx.fs.remove(path)
    else kept.push(path)
  }
  const index = await readIfExists(ctx, INSTALL_PATHS.dashboards)
  if (index !== undefined && kept.includes(INSTALL_PATHS.dashboards))
    for (const path of listedDashboards(index)) if (!kept.includes(path)) kept.push(path)
  const breaking: string[] = []
  for (const path of kept) {
    const source = await readIfExists(ctx, path)
    if (source !== undefined && IMPORTS_DASHBOARDS.test(source)) breaking.push(path)
  }
  const harmless = kept.filter((path) => !breaking.includes(path))
  if (harmless.length > 0)
    ctx.log.info(`Kept ${harmless.join(', ')}: you changed it since install.`)
  if (breaking.length > 0)
    ctx.log.warn(
      `Kept ${breaking.join(', ')} because you changed or added them, but they import @strutvane/dashboards, which is being uninstalled: npm run typecheck fails until you delete them (or remove those imports).`,
    )
}

/**
 * The installer, loaded by `node strut add dashboards` / `node strut remove dashboards`.
 *
 * @example
 * await runInstaller(installer, { projectRoot: '/srv/crm', dryRun: true })
 */
export const installer: DevkitInstaller = defineInstaller({
  name: 'dashboards',
  description: 'Admin dashboards: stat cards, trends and top-N tables computed from your models.',
  async install(ctx: DevkitInstallContext): Promise<void> {
    await writeOnce(ctx, INSTALL_PATHS.config, CONFIG_TEMPLATE)
    await registerConfig(ctx)
    await ctx.env.add('Dashboards (@strutvane/dashboards)', [
      {
        key: 'DASHBOARDS_CACHE_TTL',
        value: '60',
        comment: 'Seconds to cache each widget result (per tenant, user and row filter). 0: off.',
      },
    ])
    await writeOnce(ctx, INSTALL_PATHS.dashboards, DASHBOARDS_TEMPLATE)
    await writeOnce(ctx, INSTALL_PATHS.provider, PROVIDER_TEMPLATE)
    await registerProvider(ctx)
    ctx.log.info(NEXT_STEPS)
    // Last, so it is only printed once every step above succeeded (vishwajit-vm/strutvane-auth#29).
    ctx.log.info(installGrantsMessage())
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await unregisterProvider(ctx)
    const index = await readIfExists(ctx, INSTALL_PATHS.configIndex)
    if (index !== undefined) {
      const edited = removeConfigKey(index)
      if (edited !== index)
        await ctx.fs.write(INSTALL_PATHS.configIndex, edited, { overwrite: true })
    }
    await ctx.env.remove(ENV_KEYS)
    await removeInstalledFiles(ctx)
  },
})

export default installer
