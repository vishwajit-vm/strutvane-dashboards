/**
 * `node strut make:dashboard <name>` (package.json `strutvane.commands`): writes
 * `app/dashboards/<name>.ts` with a starter dashboard and lists it in `app/dashboards/index.ts`.
 *
 * Like every `make:` command it never overwrites the developer's file (exit 4, "conflict"), and it
 * edits the index only when it has the shape the installer wrote (`export const dashboards … = [
 * … ]`); otherwise it prints the two lines to add by hand rather than guessing.
 *
 * @module
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { type AnyCommand, defineCommand, EXIT } from '@strutvane/framework/console'
import { makeGrantsMessage } from './install/grants.ts'
import { dashboardPermissionFor } from './shared/permissions.ts'

const NAME = /^[a-z][a-z0-9_-]{0,63}$/

/**
 * Names whose identifier can't be a `const` in the generated files: JavaScript's reserved words
 * (and strict-mode ones), `index` (the index file itself) and `dashboards` (the index's own export).
 */
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'null',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  'arguments',
  'eval',
  'undefined',
  'index',
  'dashboards',
])

/**
 * Why `name` can't be a dashboard file, or `undefined` when it can.
 *
 * @example
 * nameProblem('index') // 'reserved'
 */
export function nameProblem(name: string): 'invalid' | 'reserved' | undefined {
  if (!NAME.test(name)) return 'invalid'
  if (RESERVED_NAMES.has(name) || RESERVED_NAMES.has(identifierFor(name))) return 'reserved'
  return undefined
}

/**
 * Another dashboard file whose identifier is the same once camel-cased (`sales-report` and
 * `sales_report` are both `salesReport`), or `undefined`.
 *
 * @example
 * collidingName(['sales_report.ts'], 'sales-report') // 'sales_report'
 */
export function collidingName(files: readonly string[], name: string): string | undefined {
  const wanted = identifierFor(name)
  for (const file of files) {
    if (!file.endsWith('.ts')) continue
    const other = file.slice(0, -3)
    if (other !== name && NAME.test(other) && identifierFor(other) === wanted) return other
  }
  return undefined
}

/**
 * The local identifier for a dashboard name: `sales-pipeline` → `salesPipeline`.
 *
 * @example
 * identifierFor('sales_pipeline') // 'salesPipeline'
 */
export function identifierFor(name: string): string {
  return name.replace(/[-_]+([a-z0-9])/g, (_, c: string) => c.toUpperCase())
}

/**
 * The starter file for a dashboard: no widget yet, and a commented example of each kind on a
 * `Post` model with timestamps and a `name` column (the shape most first tables have). The
 * example lines compile and answer as written once uncommented (`test/content-stub.test.ts`).
 *
 * @example
 * dashboardTemplate('sales')
 */
export function dashboardTemplate(name: string): string {
  const label = name
    .split(/[-_]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
  return `// The "${label}" dashboard. Widgets: stat (one number, optionally vs the previous period),
// trend (per hour/day/week/month) and table (top N groups). Every widget reads through your model,
// so the tenant scope, the model's policy and the <model>.viewAny row filter apply.
//
// Columns are checked against your schema when the app starts. A widget that doesn't fit (a
// missing column, long text, a table grouped by a unique column such as email) is switched off
// and logged with this file and line (also printed in the terminal with APP_ENV=local); the app
// and the other widgets keep working.
//
// Add count, sum, stat, trend or table to this import as you add widgets.
import { type Dashboard, defineDashboard } from '@strutvane/dashboards/server'
// import { Post } from '../models/post.ts'

export const ${identifierFor(name)}: Dashboard = defineDashboard({
  name: '${name}',
  label: '${label}',
  permission: '${dashboardPermissionFor(name)}',
  widgets: [
    // Examples for a Post model with timestamps and a name column:
    // stat({ name: 'new_posts', label: 'New posts', model: Post, aggregate: count(),
    //   dateField: 'created_at', periods: ['30d', '7d'], compare: true }),
    // stat({ name: 'updated_posts', label: 'Updated posts', model: Post, aggregate: count(),
    //   dateField: 'updated_at', periods: ['7d'] }),
    // trend({ name: 'per_day', label: 'Posts per day', model: Post, aggregate: count(),
    //   dateField: 'created_at', interval: 'day', periods: ['30d'] }),
    // trend({ name: 'per_week', label: 'Posts per week', model: Post, aggregate: count(),
    //   dateField: 'created_at', interval: 'week', periods: ['12w'], chart: 'bar' }),
    // Group a table by a column whose values repeat (a status, a category, a name), never by a
    // unique column (email) or long text (content):
    // table({ name: 'by_name', label: 'Posts by name', model: Post, aggregate: count(),
    //   groupBy: 'name', limit: 10 }),
  ],
})

`
}

const INDEX_ARRAY = /(\bexport\s+const\s+dashboards\b[^=]*=\s*\[)([^[\]]*)(\])/g

/**
 * List a dashboard in `app/dashboards/index.ts`.
 *
 * @returns the edited source, the same source when it is already listed, or `undefined` when the
 *   file doesn't have exactly one `export const dashboards … = [ … ]`
 *
 * @example
 * addToIndex("export const dashboards: readonly Dashboard[] = []\n", 'sales')
 */
export function addToIndex(source: string, name: string): string | undefined {
  const local = identifierFor(name)
  const specifier = `./${name}.ts`
  if (source.includes(`'${specifier}'`)) return source
  const matches = [...source.matchAll(INDEX_ARRAY)]
  const match = matches[0]
  if (matches.length !== 1 || match === undefined) return undefined
  const [whole, open = '', body = '', close = ''] = match
  const trimmed = body.trim()
  const items = trimmed === '' ? local : `${trimmed.replace(/,$/, '')}, ${local}`
  const edited = `${source.slice(0, match.index)}${open}${items}${close}${source.slice(match.index + whole.length)}`
  const importLine = `import { ${local} } from '${specifier}'\n`
  const imports = [...edited.matchAll(/^import\b[^'"]*['"][^'"\n]+['"][^\n]*\n/gm)]
  const last = imports.at(-1)
  if (last === undefined) return `${importLine}${edited}`
  const at = last.index + last[0].length
  return `${edited.slice(0, at)}${importLine}${edited.slice(at)}`
}

async function listFiles(folder: string): Promise<string[]> {
  try {
    return await readdir(folder)
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, 'code') === 'ENOENT') return []
    throw error
  }
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, 'code') === 'ENOENT') return undefined
    throw error
  }
}

/**
 * The commands this package adds.
 *
 * @example
 * export default dashboardsCommands()
 */
export function dashboardsCommands(): AnyCommand[] {
  const make = defineCommand({
    name: 'make:dashboard',
    description: 'Create a dashboard in app/dashboards',
    details:
      'Writes app/dashboards/<name>.ts with a starter dashboard and lists it in app/dashboards/index.ts. Never overwrites an existing file.',
    args: { name: { description: 'Lowercase letters, digits, - and _', required: true } },
    examples: ['node strut make:dashboard sales'],
    requiresProject: true,
    // It honours --dry-run, so it says so: framework 0.6.2+ refuses --dry-run for commands
    // that don't declare it (dry_run_unsupported). Older frameworks ignore the field.
    supportsDryRun: true,
    async run(ctx) {
      const name = ctx.args.name
      const problem = nameProblem(name)
      if (problem !== undefined) {
        ctx.out.warn(
          problem === 'invalid'
            ? `"${name}" is not a dashboard name. Use lowercase letters, digits, - and _, starting with a letter.`
            : `"${name}" is a reserved word (or the index's own name). Pick another name, such as "${name}-overview".`,
        )
        return { exitCode: EXIT.USAGE }
      }
      const root = ctx.requireProject().root
      const folder = join(root, 'app', 'dashboards')
      const clash = collidingName(await listFiles(folder), name)
      if (clash !== undefined) {
        ctx.out.warn(
          `app/dashboards/${clash}.ts already exports ${identifierFor(name)}; pick a name that differs after camel-casing.`,
        )
        return { exitCode: EXIT.CONFLICT }
      }
      const file = join(folder, `${name}.ts`)
      if ((await readIfExists(file)) !== undefined) {
        ctx.out.warn(`app/dashboards/${name}.ts already exists; nothing was changed.`)
        return { exitCode: EXIT.CONFLICT }
      }
      if (ctx.globals.dryRun) {
        ctx.out.info(
          `Would create app/dashboards/${name}.ts and list it in app/dashboards/index.ts.`,
        )
        return { data: { file: `app/dashboards/${name}.ts`, dryRun: true } }
      }
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, dashboardTemplate(name), { flag: 'wx' })
      const indexPath = join(root, 'app', 'dashboards', 'index.ts')
      const index = await readIfExists(indexPath)
      const edited = index === undefined ? undefined : addToIndex(index, name)
      if (edited === undefined) {
        ctx.out.warn(
          `List it yourself in app/dashboards/index.ts: import { ${identifierFor(name)} } from './${name}.ts', and add ${identifierFor(name)} to the dashboards array.`,
        )
      } else if (index !== undefined && edited !== index) {
        await writeFile(indexPath, edited)
      }
      ctx.out.success(
        `Created app/dashboards/${name}.ts. Grant ${dashboardPermissionFor(name)} to the roles that should see it.`,
      )
      ctx.out.info(makeGrantsMessage(name))
      return { data: { file: `app/dashboards/${name}.ts` } }
    },
  })
  return [make]
}

const commands: AnyCommand[] = dashboardsCommands()
export default commands
