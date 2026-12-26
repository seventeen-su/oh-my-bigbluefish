import type { Client, PoolClient } from 'pg'

export interface MigrationFile {
  readonly name: string
  readonly sql: string
  readonly checksum: string
}

export interface DatabaseSchemaState {
  readonly state: 'ready' | 'pending' | 'conflict'
  readonly pending: readonly string[]
  readonly reason?: string
  readonly latest: string
}

interface SchemaInspection extends DatabaseSchemaState {
  readonly initialized: boolean
  readonly orderedPrefix: boolean
  readonly missingExtensions: readonly string[]
  readonly vectorVersion?: string
}

interface MigrationOptions {
  readonly existingOnly?: boolean
  readonly beforeWrite?: (client: Client) => Promise<void>
  readonly grant?: (client: Client) => Promise<void>
  readonly signal?: AbortSignal
}

interface SchemaMigrationReport {
  readonly applied: readonly string[]
  readonly total: number
  readonly upgrading: boolean
  readonly vectorVersion?: string
}

export function findPackageMigrations(root: string): string
export function loadMigrationFiles(directory: string): readonly MigrationFile[]
export function sqlState(error: unknown): string | undefined
export function describeSchemaFailure(error: unknown): string
export function assertSameDatabase(first: string, second: string): void
export function withSchemaClient<T>(connectionString: string, work: (client: Client) => Promise<T>, signal?: AbortSignal): Promise<T>
export function inspectSchema(client: Pick<Client, 'query'> | Pick<PoolClient, 'query'>, migrations: readonly MigrationFile[]): Promise<SchemaInspection>
export function ensureMigrationTarget(connectionString: string, adminConnection?: string, migrations?: readonly MigrationFile[]): Promise<void>
export function quoteIdentifier(value: string): string
export function runSchemaMigrations(client: Client, migrations: readonly MigrationFile[], options?: MigrationOptions): Promise<SchemaMigrationReport>
