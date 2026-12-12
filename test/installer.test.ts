/**
 * The installer through the framework's real installer kit (staged, transactional writes), on a
 * skeleton-shaped app, plus the text patcher on every shape it must (and must not) edit.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { afterEach, describe, expect, test } from 'vitest'
import { addConfigKey, addProvider, removeConfigKey, removeProvider } from '../src/install/patch.ts'
import {
  mayListUsers,
  patchUserPolicy,
  USER_POLICY_PATH,
  unpatchUserPolicy,
} from '../src/install/user-policy.ts'
import installerDefault, {
  CONFIG_TEMPLATE,
  DASHBOARDS_TEMPLATE,
  EMPTY_DASHBOARDS_TEMPLATE,
  INSTALL_PATHS,
  installer,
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

  test("lets admins list users in the skeleton's UserPolicy, so the example shows its widgets (J-03)", async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    const policy = read(root, USER_POLICY_PATH)
    expect(policy).toContain("import { type AuthUser, hasAdminRole } from '@strutvane/framework'")
    expect(policy).toContain(
      'viewAny(actor: AuthUser | null): boolean {\n    return hasAdminRole(actor)',
    )
    expect(policy).toContain('viewScope(actor: AuthUser | null)')
    // The skeleton's comments stay.
    expect(policy).toContain('// Who may do what with users.')
    expect(result.messages.map((message) => message.message).join('\n')).toContain(
      'admins may now list and view users',
    )
    // A second run changes nothing.
    await checkIdempotent(installer, { projectRoot: root })
  })

  test('a CRLF copy of the skeleton policy is edited too, and keeps CRLF', async () => {
    const root = skeleton({ policy: SKELETON_USER_POLICY.replace(/\n/g, '\r\n') })
    await runInstaller(installer, { projectRoot: root })
    const policy = read(root, USER_POLICY_PATH)
    expect(policy).toContain('viewAny(actor: AuthUser | null): boolean {\r\n')
    expect(policy.replace(/\r\n/g, '')).not.toContain('\n')
  })

  test("never edits a UserPolicy the developer wrote; says what to add when it can't list users", async () => {
    const mine =
      'export default class UserPolicy {\n  view(): boolean {\n    return false\n  }\n}\n'
    const root = skeleton({ policy: mine })
    const result = await runInstaller(installer, { projectRoot: root })
    expect(read(root, USER_POLICY_PATH)).toBe(mine)
    const warnings = result.messages.filter((message) => message.level === 'warn')
    expect(warnings.map((message) => message.message).join('\n')).toContain(
      'add viewAny(user) and viewScope(user)',
    )
    const lists =
      'export default class UserPolicy {\n  viewAny(): boolean {\n    return true\n  }\n}\n'
    const other = skeleton({ policy: lists })
    const quiet = await runInstaller(installer, { projectRoot: other })
    expect(read(other, USER_POLICY_PATH)).toBe(lists)
    expect(quiet.messages.filter((message) => message.level === 'warn')).toEqual([])
    // The uninstaller leaves both alone too.
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, USER_POLICY_PATH)).toBe(mine)
  })

  test('no UserPolicy file: nothing to edit (the framework already allows admins only)', async () => {
    const root = skeleton({ policy: null })
    const result = await runInstaller(installer, { projectRoot: root })
    expect(existsSync(join(root, USER_POLICY_PATH))).toBe(false)
    expect(result.messages.filter((message) => message.level === 'warn')).toEqual([])
  })

  test('an app without a User model gets an empty dashboards file', async () => {
    const root = skeleton({ user: false })
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, INSTALL_PATHS.dashboards)).toBe(EMPTY_DASHBOARDS_TEMPLATE)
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
    writeFileSync(
      join(root, INSTALL_PATHS.dashboards),
      DASHBOARDS_TEMPLATE.replace(
        "import { User } from '../models/user.ts'\n",
        "import { User } from '../models/user.ts'\nimport { content } from './content.ts'\n",
      ).replace('[overview]', '[overview, content]'),
    )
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
    for (const path of [INSTALL_PATHS.config, INSTALL_PATHS.dashboards, USER_POLICY_PATH])
      writeFileSync(join(root, path), read(root, path).replace(/\n/g, '\r\n'))
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(existsSync(join(root, INSTALL_PATHS.config))).toBe(false)
    expect(existsSync(join(root, INSTALL_PATHS.dashboards))).toBe(false)
    expect(read(root, USER_POLICY_PATH)).toBe(SKELETON_USER_POLICY.replace(/\n/g, '\r\n'))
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

describe('user policy patch', () => {
  test('is idempotent, reversible and refuses an edited block', () => {
    const patched = patchUserPolicy(SKELETON_USER_POLICY)
    if (patched.kind !== 'patched') throw new Error('the skeleton policy was not recognised')
    expect(patchUserPolicy(patched.source)).toEqual({ kind: 'unchanged' })
    expect(unpatchUserPolicy(patched.source)).toBe(SKELETON_USER_POLICY)
    expect(unpatchUserPolicy(SKELETON_USER_POLICY)).toBeUndefined()
    const edited = patched.source.replace('return hasAdminRole(actor)\n', 'return true\n')
    expect(unpatchUserPolicy(edited)).toBeUndefined()
    expect(patchUserPolicy(`${SKELETON_USER_POLICY}${SKELETON_USER_POLICY}`)).toEqual({
      kind: 'unknown',
    })
  })

  test('mayListUsers only looks for viewAny or before', () => {
    expect(mayListUsers(SKELETON_USER_POLICY)).toBe(false)
    expect(mayListUsers('before(user) { return true }')).toBe(true)
    expect(mayListUsers('viewAny (user) { return true }')).toBe(true)
  })
})
