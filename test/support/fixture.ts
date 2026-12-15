/**
 * The test app: one tenant-scoped, soft-deleting `invoices` table on real engines (node:sqlite and
 * PGlite, in process), reached only through the framework's ORM, exactly as an app would. It has
 * every column kind dashboards care about, plus columns they must never touch (`api_token`, secret
 * by name; `internal_note`, hidden by the model; `tenant_id`; `id`; `deleted_at`).
 *
 * `posts` is the project lead's table from the 0.2.0 report: a `name` string, a `content` text, a
 * unique `email` string and timestamps (tenant-scoped, as the app's migrations make tables).
 */
import { PGlite } from '@electric-sql/pglite'
import type { Policy } from '@strutvane/framework'
import type {
  Actor,
  Decision,
  PermissionProvider,
  QueryFilter,
} from '@strutvane/framework/contracts'
import {
  Connection,
  configureOrm,
  Model,
  type ModelClass,
  pgliteDriver,
  registerSchema,
  runWithoutTenant,
  runWithTenant,
  type SchemaSnapshot,
  sql,
  sqliteDriver,
  useConnection,
} from '@strutvane/framework/database'
import { vi } from 'vitest'
import type { DashboardsPolicies } from '../../src/server/policy.ts'
import './tables.ts'

export const TENANT_A = '0193a0b2-0000-7000-8000-00000000000a'
export const TENANT_B = '0193a0b2-0000-7000-8000-00000000000b'

/**
 * The framework's sensitive column names and `x_<suffix>` for each sensitive suffix
 * (`isSensitiveColumn` in @strutvane/framework 0.5.0, read 2026-12-15), plus names only
 * dashboards' own layer catches. A parity test checks none of them is ever usable or named.
 */
export const FRAMEWORK_SENSITIVE_NAMES = [
  'password',
  'password_hash',
  'passwd',
  'passcode',
  'pin_hash',
  'token',
  'secret',
  'salt',
  'api_key',
  'apikey',
  'private_key',
  'secret_key',
  'access_key',
  'signing_key',
  'encryption_key',
  'recovery_codes',
  'otp',
  'remember_token',
  'two_factor_secret',
  'two_factor_recovery_codes',
] as const
export const FRAMEWORK_SENSITIVE_SUFFIXES = [
  'password',
  'password_hash',
  'passwd',
  'token',
  'secret',
  'api_key',
  'apikey',
  'private_key',
  'secret_key',
  'access_key',
  'signing_key',
  'encryption_key',
  'recovery_codes',
] as const
export const DASHBOARDS_ONLY_SECRETS = [
  'aws_access_key',
  'webhook_signing_key',
  'door_passcode',
  'token_digest',
  'digest',
] as const
/** Every secret name of the parity test. */
export const SECRET_NAMES: readonly string[] = [
  ...FRAMEWORK_SENSITIVE_NAMES,
  ...FRAMEWORK_SENSITIVE_SUFFIXES.map((suffix) => `x_${suffix}`),
  ...DASHBOARDS_ONLY_SECRETS,
]

/** A fixed clock: Wednesday 2026-11-18, noon UTC. */
export const NOW: Date = new Date('2026-11-18T12:00:00.000Z')

/** The schema the migrations would leave behind. */
export const snapshot: SchemaSnapshot = {
  version: 1,
  tables: {
    invoices: {
      name: 'invoices',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        { name: 'tenant_id', kind: 'uuid', nullable: false, tenant: true },
        { name: 'customer_id', kind: 'foreignId', nullable: true },
        { name: 'owner_id', kind: 'integer', nullable: false },
        {
          name: 'status',
          kind: 'enum',
          nullable: false,
          values: ['draft', 'sent', 'paid', 'void'],
        },
        { name: 'paid', kind: 'boolean', nullable: false },
        { name: 'total', kind: 'decimal', nullable: true, precision: 12, scale: 2 },
        { name: 'discount', kind: 'double', nullable: true },
        { name: 'quantity', kind: 'integer', nullable: false },
        { name: 'country', kind: 'string', nullable: true, length: 2 },
        { name: 'issued_on', kind: 'date', nullable: true },
        { name: 'sent_at', kind: 'timestamp', nullable: true },
        { name: 'api_token', kind: 'string', nullable: true, length: 80 },
        { name: 'internal_note', kind: 'text', nullable: true },
        { name: 'notes', kind: 'text', nullable: true },
        { name: 'created_at', kind: 'timestamp', nullable: true },
        { name: 'updated_at', kind: 'timestamp', nullable: true },
        { name: 'deleted_at', kind: 'timestamp', nullable: true },
      ],
      indexes: [],
    },
    posts: {
      name: 'posts',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        { name: 'tenant_id', kind: 'uuid', nullable: false, tenant: true },
        { name: 'name', kind: 'string', nullable: true, length: 255 },
        { name: 'content', kind: 'text', nullable: true },
        { name: 'email', kind: 'string', nullable: false, length: 255 },
        { name: 'created_at', kind: 'timestamp', nullable: true },
        { name: 'updated_at', kind: 'timestamp', nullable: true },
      ],
      indexes: [{ name: 'posts_email_unique', columns: ['email'], unique: true }],
    },
    // Only in the snapshot (never queried): every secret name, as varchar, integer and timestamp.
    vault: {
      name: 'vault',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        { name: 'tenant_id', kind: 'uuid', nullable: false, tenant: true },
        { name: 'label', kind: 'string', nullable: true, length: 80 },
        ...SECRET_NAMES.flatMap((name) => [
          { name, kind: 'string' as const, nullable: true, length: 80 },
          { name: `${name}_n`, kind: 'integer' as const, nullable: true },
          { name: `${name}_on`, kind: 'timestamp' as const, nullable: true },
        ]),
      ],
      indexes: [],
    },
    // Only in the snapshot: an identity table the framework treats as internal by name alone.
    sessions: {
      name: 'sessions',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        { name: 'ip_address', kind: 'string', nullable: true, length: 45 },
        { name: 'last_activity', kind: 'timestamp', nullable: true },
      ],
      indexes: [],
    },
    // Only in the snapshot: framework bookkeeping, flagged internal.
    audit_trail: {
      name: 'audit_trail',
      internal: true,
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        { name: 'ip_address', kind: 'string', nullable: true, length: 45 },
        { name: 'action', kind: 'string', nullable: false, length: 40 },
        { name: 'created_at', kind: 'timestamp', nullable: true },
      ],
      indexes: [],
    },
  },
}

const invoiceOptions = { hidden: ['internal_note'] } as const

/**
 * Invoices: tenant-scoped, soft-deleting, with a hidden note. A named class, as in an app: its
 * permission name is `invoice` and its policy is looked up by the class name.
 */
const InvoiceModel: ModelClass<'invoices', typeof invoiceOptions> = Model(
  'invoices',
  invoiceOptions,
)
export class Invoice extends InvoiceModel {}

/** Posts: the lead's table (a `name` string, a `content` text, a unique `email`). */
const postOptions = {} as const
const PostModel: ModelClass<'posts', typeof postOptions> = Model('posts', postOptions)
export class Post extends PostModel {}

/** Every secret name the framework (and dashboards) knows, in one table; only label is usable. */
const vaultOptions = {} as const
const VaultModel: ModelClass<'invoices', typeof vaultOptions> = Model(
  'vault' as 'invoices',
  vaultOptions,
)
export class Vault extends VaultModel {}

/** Framework bookkeeping (`internal: true`): never readable by a widget. */
const auditOptions = {} as const
const AuditModel: ModelClass<'invoices', typeof auditOptions> = Model(
  'audit_trail' as 'invoices',
  auditOptions,
)
export class AuditTrail extends AuditModel {}

/** A session table, internal by its name (identity bookkeeping). */
const sessionOptions = {} as const
const SessionModel: ModelClass<'invoices', typeof sessionOptions> = Model(
  'sessions' as 'invoices',
  sessionOptions,
)
export class Session extends SessionModel {}

/** The in-process engines every data test runs on. */
export const ENGINES = ['sqlite', 'pglite'] as const
export type EngineName = (typeof ENGINES)[number]

/**
 * Open a fresh database on `engine`, create the table, and point the ORM at it.
 *
 * @example
 * const connection = await openEngine('sqlite')
 */
export async function openEngine(engine: EngineName): Promise<Connection> {
  registerSchema(snapshot)
  configureOrm({ tenancy: { column: 'tenant_id' }, onUnsafeTenancy: () => undefined })
  const connection =
    engine === 'sqlite'
      ? new Connection(sqliteDriver(':memory:'))
      : new Connection(pgliteDriver(await PGlite.create()))
  await runWithoutTenant('test fixture: create the table', async () => {
    if (engine === 'sqlite') {
      await connection.run(sql`CREATE TABLE "invoices" (
        "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        "tenant_id" CHAR(36) NOT NULL,
        "customer_id" INTEGER NULL,
        "owner_id" INTEGER NOT NULL DEFAULT 0,
        "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
        "paid" INTEGER NOT NULL DEFAULT 0,
        "total" NUMERIC NULL,
        "discount" REAL NULL,
        "quantity" INTEGER NOT NULL DEFAULT 0,
        "country" VARCHAR(2) NULL,
        "issued_on" DATE NULL,
        "sent_at" TEXT NULL,
        "api_token" VARCHAR(80) NULL,
        "internal_note" TEXT NULL,
        "notes" TEXT NULL,
        "created_at" TEXT NULL,
        "updated_at" TEXT NULL,
        "deleted_at" TEXT NULL
      )`)
    } else {
      await connection.run(sql`CREATE TABLE "invoices" (
        "id" BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        "tenant_id" UUID NOT NULL,
        "customer_id" BIGINT NULL,
        "owner_id" INTEGER NOT NULL DEFAULT 0,
        "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
        "paid" BOOLEAN NOT NULL DEFAULT FALSE,
        "total" DECIMAL(12, 2) NULL,
        "discount" DOUBLE PRECISION NULL,
        "quantity" INTEGER NOT NULL DEFAULT 0,
        "country" VARCHAR(2) NULL,
        "issued_on" DATE NULL,
        "sent_at" TIMESTAMP(3) WITH TIME ZONE NULL,
        "api_token" VARCHAR(80) NULL,
        "internal_note" TEXT NULL,
        "notes" TEXT NULL,
        "created_at" TIMESTAMP(3) WITH TIME ZONE NULL,
        "updated_at" TIMESTAMP(3) WITH TIME ZONE NULL,
        "deleted_at" TIMESTAMP(3) WITH TIME ZONE NULL
      )`)
    }
  })
  await runWithoutTenant('test fixture: create the posts table', () =>
    createPosts(connection, engine === 'sqlite' ? 'sqlite' : 'postgres'),
  )
  useConnection(connection)
  return connection
}

/** The SQL dialects the `posts` table is created on (in process and on real servers). */
export type PostsDialect = 'sqlite' | 'postgres' | 'mysql'

/**
 * Point the ORM at a server `connection` (MySQL or PostgreSQL) and create only the `posts` table
 * there: what the integration suite needs.
 *
 * @example
 * await openPostsOn(new Connection(await connectMysqlFamily({ uri })), 'mysql')
 */
export async function openPostsOn(connection: Connection, dialect: PostsDialect): Promise<void> {
  registerSchema(snapshot)
  configureOrm({ tenancy: { column: 'tenant_id' }, onUnsafeTenancy: () => undefined })
  await runWithoutTenant('test fixture: create the posts table', () =>
    createPosts(connection, dialect),
  )
  useConnection(connection)
}

/**
 * Create the `posts` table on `dialect`, as its migration would.
 *
 * @example
 * await createPosts(connection, 'mysql')
 */
export async function createPosts(connection: Connection, dialect: PostsDialect): Promise<void> {
  if (dialect === 'sqlite') {
    await connection.run(sql`CREATE TABLE "posts" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      "tenant_id" CHAR(36) NOT NULL,
      "name" VARCHAR(255) NULL,
      "content" TEXT NULL,
      "email" VARCHAR(255) NOT NULL,
      "created_at" TEXT NULL,
      "updated_at" TEXT NULL
    )`)
    await connection.run(sql`CREATE UNIQUE INDEX "posts_email_unique" ON "posts" ("email")`)
  } else if (dialect === 'postgres') {
    await connection.run(sql`CREATE TABLE "posts" (
      "id" BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      "tenant_id" UUID NOT NULL,
      "name" VARCHAR(255) NULL,
      "content" TEXT NULL,
      "email" VARCHAR(255) NOT NULL,
      "created_at" TIMESTAMP(3) WITH TIME ZONE NULL,
      "updated_at" TIMESTAMP(3) WITH TIME ZONE NULL,
      CONSTRAINT "posts_email_unique" UNIQUE ("email")
    )`)
  } else {
    await connection.run(sql`CREATE TABLE \`posts\` (
      \`id\` BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      \`tenant_id\` CHAR(36) NOT NULL,
      \`name\` VARCHAR(255) NULL,
      \`content\` TEXT NULL,
      \`email\` VARCHAR(255) NOT NULL,
      \`created_at\` DATETIME(3) NULL,
      \`updated_at\` DATETIME(3) NULL,
      UNIQUE KEY \`posts_email_unique\` (\`email\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
  }
}

/** A post to seed; `email` defaults to a unique value. */
export interface PostSeed {
  readonly name?: string | null
  readonly content?: string | null
  readonly email?: string
  /** When it was written (the clock is set to it: timestamps are the framework's to manage). */
  readonly created_at: Date
  /** When it was last edited, if later. */
  readonly updated_at?: Date
}

let postSerial = 0

/**
 * Create posts, each at its own `created_at` (and edited at its `updated_at`): the clock is faked
 * around each write, because the framework manages timestamps and refuses them as input. The
 * posts belong to `tenantId`.
 *
 * @example
 * await seedPosts(TENANT_A, [{ name: 'Ada', created_at: NOW }])
 */
export async function seedPosts(tenantId: string, rows: readonly PostSeed[]): Promise<void> {
  await runWithTenant(tenantId, () => seedPostRows(rows))
}

async function seedPostRows(rows: readonly PostSeed[]): Promise<void> {
  try {
    for (const row of rows) {
      postSerial += 1
      vi.useFakeTimers({ toFake: ['Date'], now: row.created_at })
      const post = await Post.forceCreate({
        email: row.email ?? `author-${postSerial}@example.test`,
        name: row.name ?? null,
        content: row.content ?? null,
      })
      if (row.updated_at !== undefined) {
        vi.setSystemTime(row.updated_at)
        await post.forceFill({ content: `${row.content ?? ''} (edited)` }).save()
      }
    }
  } finally {
    vi.useRealTimers()
  }
}

/**
 * Delete every row (inside a declared no-tenant scope, so the statement guard allows it).
 *
 * @example
 * await clearTables(connection)
 */
export async function clearTables(connection: Connection): Promise<void> {
  await runWithoutTenant('test fixture: empty the table', async () => {
    await connection.run(sql`DELETE FROM "invoices"`)
    await connection.run(sql`DELETE FROM "posts"`)
  })
}

/** Fields an invoice row may be seeded with. */
export interface InvoiceSeed {
  readonly customer_id?: number | null
  readonly owner_id?: number
  readonly status?: 'draft' | 'sent' | 'paid' | 'void'
  readonly paid?: boolean
  readonly total?: string | null
  readonly discount?: number | null
  readonly quantity?: number
  readonly country?: string | null
  readonly issued_on?: string | null
  readonly sent_at?: Date | null
  readonly api_token?: string | null
  readonly internal_note?: string | null
}

/**
 * Create invoices as `tenantId`; returns the created models.
 *
 * @example
 * await seedInvoices(TENANT_A, [{ status: 'paid', total: '10.00' }])
 */
export async function seedInvoices(
  tenantId: string,
  rows: readonly InvoiceSeed[],
): Promise<{ delete(): Promise<unknown> }[]> {
  return runWithTenant(tenantId, async () => {
    const created: { delete(): Promise<unknown> }[] = []
    for (const row of rows)
      created.push(await Invoice.forceCreate({ owner_id: 1, quantity: 1, ...row }))
    return created
  })
}

/** A test actor. */
export const USER: Actor = { id: '7', type: 'user', roles: ['member'], attrs: {} }
/** Another actor in the same tenant. */
export const OTHER: Actor = { id: '8', type: 'user', roles: ['member'], attrs: {} }

/** Options of {@link permissions}. */
export interface TestPermissions {
  /** Permissions `can` allows (exact strings). Default: everything. */
  readonly granted?: readonly string[]
  /** The `viewAny` row filter per resource. Default `{ op: 'true' }` when granted. */
  readonly filters?: Readonly<Record<string, QueryFilter>>
  /** The fields `filterableFields` returns; omit for a provider without field rules. */
  readonly readable?: readonly string[]
  /** Make every call throw (a broken provider). */
  readonly broken?: boolean
}

/**
 * A deny-by-default PermissionProvider for tests that records its calls.
 *
 * @example
 * const perms = permissions({ granted: ['dashboards.sales', 'invoice.viewAny'] })
 */
export function permissions(
  options: TestPermissions = {},
): PermissionProvider & { readonly calls: string[] } {
  const calls: string[] = []
  const allowed = (action: string): boolean =>
    options.granted === undefined || options.granted.includes(action)
  const guard = (): void => {
    if (options.broken === true) throw new Error('permission store unavailable')
  }
  return {
    calls,
    ...(options.readable === undefined
      ? {}
      : {
          async filterableFields(): Promise<ReadonlySet<string>> {
            guard()
            calls.push('fields')
            return new Set(options.readable)
          },
        }),
    async can(_actor: Actor | null, action: string): Promise<Decision> {
      guard()
      calls.push(`can:${action}`)
      const ok = allowed(action)
      return { allowed: ok, reason: ok ? 'allow:test' : 'default-deny' }
    },
    async filterFor(_actor: Actor | null, action: string, resource: string): Promise<QueryFilter> {
      guard()
      calls.push(`filter:${action}`)
      const custom = options.filters?.[resource]
      if (custom !== undefined) return custom
      return allowed(action) ? { op: 'true' } : { op: 'false' }
    },
  }
}

/**
 * A policy registry for tests: the given policy per model name; models not listed have none (the
 * handler then falls back to admins only, like a generated controller).
 *
 * @example
 * const policies = testPolicies({ Invoice: { viewAny: () => true, viewScope: () => true } })
 */
export function testPolicies(
  byName: Readonly<Record<string, Policy<unknown>>>,
): DashboardsPolicies & { readonly asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    async discover(model) {
      asked.push(model.name)
      return Object.hasOwn(byName, model.name) ? byName[model.name] : undefined
    },
  }
}

/** A policy that lets anyone list every invoice and read every field. */
export const OPEN_POLICY: Policy<unknown> = Object.freeze({
  viewAny: () => true,
  viewScope: () => true,
})
