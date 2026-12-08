/**
 * `@strutvane/dashboards/installer`: what `node strut install:dashboards` runs (declared as
 * `strutvane.installer` in package.json, blueprint §3.3). It installs dashboards completely, in one
 * transaction the framework's devkit previews (`--dry-run --diff`) and commits or rolls back:
 *
 * 1. `config/dashboards.ts`: the settings (kept if it exists: it is the app's).
 * 2. `config/index.ts`: lists it under the `dashboards` key, so `config('dashboards')` loads it.
 * 3. `.env` / `.env.example`: `DASHBOARDS_CACHE_TTL=60`.
 * 4. `app/dashboards/index.ts`: the app's dashboard list, with an example on the skeleton's `User`
 *    model when there is one (kept if it exists).
 * 5. `app/providers/dashboards.provider.ts`: the provider with that list (kept if it exists).
 * 6. `bootstrap/providers.ts`: registers that provider (an older app with `strutvane.config.ts`
 *    gets it through the framework's config patcher instead).
 *
 * Nothing here hard-codes another package, install order never changes the result, and running it
 * twice changes nothing the second time. A file that doesn't look like the skeleton's is never
 * guessed at: the installer prints the line to add by hand instead. `uninstall` reverses steps 2,
 * 3 and 6 and keeps the app's own files (1, 4, 5: they may hold the developer's work).
 *
 * @module
 */
import {
  type DevkitInstallContext,
  type DevkitInstaller,
  defineInstaller,
} from '@strutvane/framework/devkit'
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
  /** The most rows one widget may read; above it the widget asks for a shorter period. */
  maxRows: 20_000,
  /** Widget requests one user may make per minute (false: no limit). */
  rateLimit: 120,
  /** Widget computations running at once in this process. */
  maxConcurrent: 4,
  /** Milliseconds before a slow widget answers 503. */
  timeoutMs: 10_000,
}))
`

/** `app/dashboards/index.ts` when the app has the skeleton's `User` model. */
export const DASHBOARDS_TEMPLATE = `// Your dashboards. Add one with: node strut make:dashboard <name>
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
`

/** `app/dashboards/index.ts` for an app without a `User` model. */
export const EMPTY_DASHBOARDS_TEMPLATE = `// Your dashboards. Add one with: node strut make:dashboard <name>
import type { Dashboard } from '@strutvane/dashboards/server'

export const dashboards: readonly Dashboard[] = []
`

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

/**
 * The installer, loaded by `node strut install:dashboards` / `node strut remove dashboards`.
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
    const hasUser = await ctx.fs.exists(INSTALL_PATHS.userModel)
    await writeOnce(
      ctx,
      INSTALL_PATHS.dashboards,
      hasUser ? DASHBOARDS_TEMPLATE : EMPTY_DASHBOARDS_TEMPLATE,
    )
    await writeOnce(ctx, INSTALL_PATHS.provider, PROVIDER_TEMPLATE)
    await registerProvider(ctx)
    ctx.log.info(
      `Dashboards are served under /api/_dashboards. Add one with node strut make:dashboard <name>; grant its permission (e.g. dashboards.overview) to the roles that should see it.`,
    )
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
    ctx.log.info(
      `${INSTALL_PATHS.config}, ${INSTALL_PATHS.dashboards} and ${INSTALL_PATHS.provider} were kept: delete them if you no longer need them.`,
    )
  },
})

export default installer
