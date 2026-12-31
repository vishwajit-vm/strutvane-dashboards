/**
 * The installer through the framework's real installer kit (staged, transactional writes), on a
 * skeleton-shaped app, plus the text patcher on every shape it must (and must not) edit.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { afterEach, describe, expect, test } from 'vitest'
import { addToIndex } from '../src/commands.ts'
import { addConfigKey, addProvider, removeConfigKey, removeProvider } from '../src/install/patch.ts'
import installerDefault, {
  CONFIG_TEMPLATE,
  DASHBOARDS_TEMPLATE,
  EMPTY_DASHBOARDS_TEMPLATE,
  INSTALL_PATHS,
  installer,
  NEXT_STEPS,
  PROVIDER_TEMPLATE,
} from '../src/installer.ts'
import { SKELETON_USER_MODEL, SKELETON_USER_POLICY } from './support/skeleton.ts'

const PROVIDERS = `// The service providers that run at boot.
import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'
import cache from './cache.ts'

export default { app, cache } satisfies ConfigFiles
`

/** The `app/dashboards/index.ts` 0.1.1 to 0.2.0 wrote (main a9eb5f9). */
const INDEX_0_2_0 = `// Your dashboards (@strutvane/dashboards), served as JSON under /api/_dashboards.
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
`

/** The `app/dashboards/index.ts` 0.1.0 wrote for an app with a `User` model (main c5abfb1). */
const LEGACY_USER_INDEX = `// Your dashboards. Add one with: node strut make:dashboard <name>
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

const USER_POLICY_PATH = 'app/policies/user.policy.ts'

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function skeleton(
  options: { readonly user?: boolean; readonly policy?: string | null } = {},
): string {
  const root = mkdtempSync(join(tmpdir(), 'dashboards-install-'))
  temps.push(root)
  mkdirSync(join(root, 'bootstrap'), { recursive: true })
  mkdirSync(join(root, 'config'), { recursive: true })
  mkdirSync(join(root, 'app', 'models'), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  if (options.user !== false) {
    writeFileSync(join(root, INSTALL_PATHS.userModel), SKELETON_USER_MODEL)
    const policy = options.policy === undefined ? SKELETON_USER_POLICY : options.policy
    if (policy !== null) {
      mkdirSync(join(root, 'app', 'policies'), { recursive: true })
      writeFileSync(join(root, USER_POLICY_PATH), policy)
    }
  }
  writeFileSync(join(root, '.env'), 'APP_NAME=Blog\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "blog", "private": true }\n')
  return root
}

const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8')

describe('installer', () => {
  test('writes config, dashboards, provider and env, and registers provider and config', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, INSTALL_PATHS.config)).toBe(CONFIG_TEMPLATE)
    expect(CONFIG_TEMPLATE).toContain("env.integer('DASHBOARDS_CACHE_TTL', 60)")
    expect(CONFIG_TEMPLATE).toContain('maxGroups: 10_000')
    expect(CONFIG_TEMPLATE).toContain('maxRows: 20_000')
    expect(CONFIG_TEMPLATE).toContain('rateLimit: 120')
    expect(read(root, INSTALL_PATHS.dashboards)).toBe(DASHBOARDS_TEMPLATE)
    expect(read(root, INSTALL_PATHS.provider)).toBe(PROVIDER_TEMPLATE)
    expect(read(root, '.env')).toMatch(/^DASHBOARDS_CACHE_TTL=60$/m)
    expect(read(root, '.env.example')).toMatch(/^DASHBOARDS_CACHE_TTL=/m)
    expect(read(root, 'bootstrap/providers.ts')).toContain(
      "import dashboardsProvider from '../app/providers/dashboards.provider.ts'",
    )
    expect(read(root, 'bootstrap/providers.ts')).toContain(
      '[AppServiceProvider, dashboardsProvider]',
    )
    expect(read(root, 'config/index.ts')).toContain("import dashboards from './dashboards.ts'")
    expect(read(root, 'config/index.ts')).toContain('{ app, cache, dashboards }')
    expect(installerDefault).toBe(installer)
  })

  test('every app gets the same example file: no widget on any model, and a guide (J-03)', async () => {
    for (const root of [skeleton(), skeleton({ user: false })]) {
      const result = await runInstaller(installer, { projectRoot: root })
      const index = read(root, INSTALL_PATHS.dashboards)
      expect(index).toBe(DASHBOARDS_TEMPLATE)
      expect(EMPTY_DASHBOARDS_TEMPLATE).toBe(DASHBOARDS_TEMPLATE)
      // Nothing but the type import is live code: no model is imported, no widget is declared.
      const live = index.split('\n').filter((line) => line !== '' && !line.startsWith('//'))
      expect(live).toEqual([
        "import type { Dashboard } from '@strutvane/dashboards/server'",
        'export const dashboards: readonly Dashboard[] = []',
      ])
      expect(index).toContain('node strut make:dashboard')
      expect(index).toContain('app/policies/user.policy.ts lets nobody list users')
      const messages = result.messages.map((message) => message.message)
      expect(messages.at(-2)).toBe(NEXT_STEPS)
    }
    expect(NEXT_STEPS).toContain('node strut make:dashboard <name>')
    expect(NEXT_STEPS).toContain('add viewAny(user) and viewScope(user) there yourself')
    expect(NEXT_STEPS).toContain('The installer never edits your policies.')
  })

  test('never touches app/policies, on install or uninstall', async () => {
    const root = skeleton()
    const mine = 'export default class PostPolicy {}\n'
    writeFileSync(join(root, 'app', 'policies', 'post.policy.ts'), mine)
    const installed = await runInstaller(installer, { projectRoot: root })
    const undone = await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    for (const result of [installed, undone])
      expect(
        result.changes
          .map((change) => change.path)
          .filter((path) => path.startsWith('app/policies/')),
      ).toEqual([])
    expect(read(root, USER_POLICY_PATH)).toBe(SKELETON_USER_POLICY)
    expect(read(root, 'app/policies/post.policy.ts')).toBe(mine)
  })

  test('is idempotent and keeps the app-owned files', async () => {
    const root = skeleton()
    await checkIdempotent(installer, { projectRoot: root })
    writeFileSync(join(root, INSTALL_PATHS.config), '// mine\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, INSTALL_PATHS.config)).toBe('// mine\n')
  })

  test('leaves unrecognised files alone and says what to add', async () => {
    const root = skeleton()
    writeFileSync(join(root, 'bootstrap', 'providers.ts'), 'export default loadProviders()\n')
    writeFileSync(join(root, 'config', 'index.ts'), 'export default loadConfig()\n')
    const result = await runInstaller(installer, { projectRoot: root })
    expect(read(root, 'bootstrap/providers.ts')).toBe('export default loadProviders()\n')
    expect(read(root, 'config/index.ts')).toBe('export default loadConfig()\n')
    const warnings = result.messages
      .filter((message) => message.level === 'warn')
      .map((message) => message.message)
      .join('\n')
    expect(warnings).toContain('bootstrap/providers.ts has an unexpected shape')
    expect(warnings).toContain('config/index.ts has an unexpected shape')
  })

  test('missing files: a warning, never a guess', async () => {
    const root = skeleton()
    rmSync(join(root, 'bootstrap', 'providers.ts'))
    rmSync(join(root, 'config', 'index.ts'))
    const result = await runInstaller(installer, { projectRoot: root })
    const warnings = result.messages
      .filter((message) => message.level === 'warn')
      .map((message) => message.message)
      .join('\n')
    expect(warnings).toContain('config/index.ts was not found')
    expect(warnings).toContain('Neither bootstrap/providers.ts nor strutvane.config.ts')
    // Uninstall on the same app is a no-op for the missing files.
    const undone = await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(undone.committed).toBe(true)
  })

  test('uninstall undoes everything install wrote, byte for byte (J-08)', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    const undone = await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, 'config/index.ts')).toBe(CONFIG_INDEX)
    expect(read(root, USER_POLICY_PATH)).toBe(SKELETON_USER_POLICY)
    expect(read(root, '.env')).not.toContain('DASHBOARDS_CACHE_TTL')
    // Nothing left that imports the uninstalled package (so `npm run typecheck` still passes).
    expect(existsSync(join(root, INSTALL_PATHS.config))).toBe(false)
    expect(existsSync(join(root, INSTALL_PATHS.dashboards))).toBe(false)
    expect(existsSync(join(root, INSTALL_PATHS.provider))).toBe(false)
    expect(undone.messages.filter((message) => message.level === 'warn')).toEqual([])
  })

  test('uninstall keeps files the developer changed or added, and names the ones that stop compiling', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    // What `node strut make:dashboard content` leaves behind: a new file listed in the index.
    writeFileSync(
      join(root, 'app', 'dashboards', 'content.ts'),
      "import { type Dashboard, defineDashboard } from '@strutvane/dashboards/server'\nexport const content: Dashboard = defineDashboard({ name: 'content', label: 'Content', permission: 'dashboards.content', widgets: [] })\n",
    )
    const listed = addToIndex(read(root, INSTALL_PATHS.dashboards), 'content')
    if (listed === undefined) throw new Error('make:dashboard could not list the dashboard')
    writeFileSync(join(root, INSTALL_PATHS.dashboards), listed)
    writeFileSync(join(root, INSTALL_PATHS.config), `${CONFIG_TEMPLATE}// tuned\n`)
    const undone = await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(existsSync(join(root, INSTALL_PATHS.dashboards))).toBe(true)
    expect(existsSync(join(root, 'app', 'dashboards', 'content.ts'))).toBe(true)
    expect(existsSync(join(root, INSTALL_PATHS.config))).toBe(true)
    // The provider was not changed, so it goes (it only imports the package and the index).
    expect(existsSync(join(root, INSTALL_PATHS.provider))).toBe(false)
    const warnings = undone.messages.filter((message) => message.level === 'warn')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.message).toContain(
      'app/dashboards/index.ts, app/dashboards/content.ts because you changed or added them',
    )
    expect(warnings[0]?.message).toContain('npm run typecheck fails until you delete them')
    const infos = undone.messages.map((message) => message.message).join('\n')
    expect(infos).toContain('Kept config/dashboards.ts: you changed it since install.')
  })

  test('uninstall treats CRLF copies of the installed files as unchanged', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    for (const path of [INSTALL_PATHS.config, INSTALL_PATHS.dashboards])
      writeFileSync(join(root, path), read(root, path).replace(/\n/g, '\r\n'))
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(existsSync(join(root, INSTALL_PATHS.config))).toBe(false)
    expect(existsSync(join(root, INSTALL_PATHS.dashboards))).toBe(false)
  })

  test('uninstall also deletes the unchanged index files earlier versions wrote', async () => {
    const legacy = [
      LEGACY_USER_INDEX,
      INDEX_0_2_0,
      "// Your dashboards. Add one with: node strut make:dashboard <name>\nimport type { Dashboard } from '@strutvane/dashboards/server'\n\nexport const dashboards: readonly Dashboard[] = []\n",
    ]
    for (const index of legacy) {
      const root = skeleton()
      await runInstaller(installer, { projectRoot: root })
      writeFileSync(join(root, INSTALL_PATHS.dashboards), index)
      const undone = await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
      expect(existsSync(join(root, INSTALL_PATHS.dashboards))).toBe(false)
      expect(undone.messages.filter((message) => message.level === 'warn')).toEqual([])
    }
  })

  test('a dry run writes nothing', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root, dryRun: true })
    expect(result.committed).toBe(false)
    expect(existsSync(join(root, INSTALL_PATHS.config))).toBe(false)
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
  })
})

describe('patch', () => {
  test('adds to one-line, empty and multi-line lists, following their layout', () => {
    expect(addProvider('const providers = [ A ]\n')).toBe(
      "import dashboardsProvider from '../app/providers/dashboards.provider.ts'\nconst providers = [ A, dashboardsProvider ]\n",
    )
    expect(addProvider("import x from 'x'\nconst providers = []\n")).toBe(
      "import x from 'x'\nimport dashboardsProvider from '../app/providers/dashboards.provider.ts'\nconst providers = [dashboardsProvider]\n",
    )
    expect(addProvider('const providers = [A,]\n')).toContain('[A, dashboardsProvider,]')
    expect(addProvider('const providers = [\n    A,\n    B,\n]\n')).toContain(
      '[\n    A,\n    B,\n    dashboardsProvider,\n]',
    )
    expect(addProvider('const providers = [\n  A\n]\n')).toContain(
      '[\n  A,\n  dashboardsProvider\n]',
    )
    expect(addProvider('const providers = [\n]\n')).toContain('[\n  dashboardsProvider,\n]')
  })

  test('is idempotent and refuses unknown shapes', () => {
    const once = addProvider(PROVIDERS) ?? ''
    expect(addProvider(once)).toBe(once)
    expect(addProvider('export default []\n')).toBeUndefined()
    expect(addProvider('const providers = [A]\nconst providers = [B]\n')).toBeUndefined()
    const config = addConfigKey(CONFIG_INDEX) ?? ''
    expect(addConfigKey(config)).toBe(config)
    expect(addConfigKey('export default config\n')).toBeUndefined()
  })

  test('removal restores the original byte for byte, in every list shape', () => {
    for (const source of [
      PROVIDERS,
      "import x from 'x'\nconst providers = [\n  A,\n  B,\n]\n",
      "import x from 'x'\nconst providers = [\n  A\n]\n",
      "import x from 'x'\nconst providers = []\n",
      "import x from 'x'\nconst providers = [A,]\n",
    ]) {
      const added = addProvider(source) ?? ''
      expect(removeProvider(added), source).toBe(source)
    }
    const config = addConfigKey(CONFIG_INDEX) ?? ''
    expect(removeConfigKey(config)).toBe(CONFIG_INDEX)
    expect(removeConfigKey(CONFIG_INDEX)).toBe(CONFIG_INDEX)
    expect(removeProvider(PROVIDERS)).toBe(PROVIDERS)
    // Our import without a recognisable list: the import goes, the rest stays.
    expect(
      removeProvider(
        "import dashboardsProvider from '../app/providers/dashboards.provider.ts'\nexport default x\n",
      ),
    ).toBe('export default x\n')
  })
})
