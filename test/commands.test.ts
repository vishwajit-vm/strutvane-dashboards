/** `make:dashboard`: the generated file, the index edit and the command's refusals. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CommandContext } from '@strutvane/framework/console'
import { afterEach, describe, expect, test } from 'vitest'
import commands, {
  addToIndex,
  collidingName,
  dashboardTemplate,
  identifierFor,
  nameProblem,
} from '../src/commands.ts'
import { EMPTY_DASHBOARDS_TEMPLATE } from '../src/installer.ts'

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function project(index?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'dashboards-make-'))
  temps.push(root)
  if (index !== undefined) {
    mkdirSync(join(root, 'app', 'dashboards'), { recursive: true })
    writeFileSync(join(root, 'app', 'dashboards', 'index.ts'), index)
  }
  return root
}

interface Ran {
  readonly exitCode: number | undefined
  readonly lines: string[]
}

async function make(root: string, name: string, dryRun = false): Promise<Ran> {
  const command = commands.find((c) => c.name === 'make:dashboard')
  if (command === undefined) throw new Error('make:dashboard is missing')
  const lines: string[] = []
  const out = {
    json: false,
    warnings: [],
    line: (t = '') => lines.push(t),
    success: (t: string) => lines.push(`ok: ${t}`),
    info: (t: string) => lines.push(`info: ${t}`),
    warn: (t: string) => lines.push(`warn: ${t}`),
    table: () => undefined,
    raw: (t: string) => lines.push(t),
  }
  const ctx = {
    args: { name },
    globals: { dryRun },
    out,
    requireProject: () => ({ root, packageJson: {} }),
  } as unknown as CommandContext
  const outcome = await command.run(ctx)
  return { exitCode: outcome?.exitCode, lines }
}

describe('make:dashboard', () => {
  test('reserved words, the index and names that collide after camel-casing are refused', async () => {
    for (const name of ['index', 'class', 'default', 'dashboards', 'new']) {
      expect(nameProblem(name), name).toBe('reserved')
      expect((await make(project(EMPTY_DASHBOARDS_TEMPLATE), name)).exitCode, name).toBe(2)
    }
    expect(nameProblem('Sales')).toBe('invalid')
    expect(nameProblem('sales')).toBeUndefined()
    expect(collidingName(['index.ts', 'sales_report.ts'], 'sales-report')).toBe('sales_report')
    expect(collidingName(['sales-report.ts', 'notes.md'], 'sales-report')).toBeUndefined()
    const root = project(EMPTY_DASHBOARDS_TEMPLATE)
    expect((await make(root, 'sales_report')).exitCode).toBeUndefined()
    const clash = await make(root, 'sales-report')
    expect(clash.exitCode).toBe(4)
    expect(clash.lines.join(' ')).toMatch(/salesReport/)
  })

  test('writes the file and lists it in the index', async () => {
    const root = project(EMPTY_DASHBOARDS_TEMPLATE)
    const ran = await make(root, 'sales-pipeline')
    expect(ran.exitCode).toBeUndefined()
    const file = readFileSync(join(root, 'app', 'dashboards', 'sales-pipeline.ts'), 'utf8')
    expect(file).toBe(dashboardTemplate('sales-pipeline'))
    expect(file).toContain("permission: 'dashboards.sales-pipeline'")
    expect(file).toContain("label: 'Sales Pipeline'")
    const index = readFileSync(join(root, 'app', 'dashboards', 'index.ts'), 'utf8')
    expect(index).toContain("import { salesPipeline } from './sales-pipeline.ts'")
    expect(index).toContain('= [salesPipeline]')
    expect(ran.lines.join('\n')).toContain('Grant dashboards.sales-pipeline')
  })

  test('never overwrites, refuses bad names, and a dry run writes nothing', async () => {
    const root = project(EMPTY_DASHBOARDS_TEMPLATE)
    await make(root, 'sales')
    expect((await make(root, 'sales')).exitCode).toBe(4)
    expect((await make(root, '../evil')).exitCode).toBe(2)
    expect((await make(root, 'Sales')).exitCode).toBe(2)
    // // The CLI passes --dry-run only to commands that declare it (framework 0.6.2+).
    expect(commands.find((c) => c.name === 'make:dashboard')?.supportsDryRun).toBe(true)
    const dry = await make(root, 'ops', true)
    expect(dry.lines.join('')).toContain('Would create')
    expect(() => readFileSync(join(root, 'app', 'dashboards', 'ops.ts'))).toThrow()
  })

  test('without an index, or with an unknown shape, it says what to add', async () => {
    const none = await make(project(), 'sales')
    expect(none.lines.join('\n')).toContain('List it yourself')
    const odd = project('export default loadDashboards()\n')
    const ran = await make(odd, 'sales')
    expect(ran.lines.join('\n')).toContain('List it yourself')
    expect(readFileSync(join(odd, 'app', 'dashboards', 'index.ts'), 'utf8')).toBe(
      'export default loadDashboards()\n',
    )
  })
})

describe('index edits', () => {
  test('appends to empty and non-empty lists, idempotently', () => {
    const once = addToIndex(EMPTY_DASHBOARDS_TEMPLATE, 'sales') ?? ''
    expect(addToIndex(once, 'sales')).toBe(once)
    const twice = addToIndex(once, 'ops') ?? ''
    expect(twice).toContain('= [sales, ops]')
    expect(addToIndex('export const dashboards = [a,]\n', 'b')).toBe(
      "import { b } from './b.ts'\nexport const dashboards = [a, b]\n",
    )
    expect(addToIndex('const x = 1\n', 'b')).toBeUndefined()
  })

  test('identifiers are camelCase', () => {
    expect(identifierFor('sales')).toBe('sales')
    expect(identifierFor('sales_q4-2026')).toBe('salesQ42026')
  })
})
