/**
 * PG 测试库派生：只给一个 `OMB_TEST_DATABASE_URL`，其余套件用的 `OMB_*_TEST_DATABASE_URL`
 * 自动派生为 `<主库>_<suffix>`。
 *
 * 为什么必须派生而不是复用固定名：这些套件（audit/outbox/projection/runtime/...）会
 * `migrateDatabase + truncateAll`，固定名 `omb_v7_test_audit` 会被上一个分支/上一次运行
 * 用旧迁移内容建过；迁移校验和是“文件变了就拒绝”，于是在并行 worktree 里表现为
 * `019_adoption_receipts.sql 校验和变化`。派生名让每个任务/每次运行拥有自己的可抛弃库，
 * 既保留“独立库”的设计，也不依赖调用者手动导出 12 个变量。
 *
 * 显式设置的环境变量永远优先（CI/单文件调试可以指到自己的库）。
 */
const AUXILIARY_SUFFIXES: Readonly<Record<string, string>> = {
  OMB_AUDIT_TEST_DATABASE_URL: 'audit',
  OMB_INTEGRATION_TEST_DATABASE_URL: 'integration',
  OMB_OUTBOX_TEST_DATABASE_URL: 'outbox',
  OMB_PROJECTION_TEST_DATABASE_URL: 'projection',
  OMB_RECOVERY_TEST_DATABASE_URL: 'recovery',
  OMB_RUNTIME_TEST_DATABASE_URL: 'runtime',
  OMB_SCHEDULE_TEST_DATABASE_URL: 'schedule',
  OMB_SCHEMA_TEST_DATABASE_URL: 'schema',
  OMB_SHADOW_TEST_DATABASE_URL: 'shadow',
  OMB_TRUST_TEST_DATABASE_URL: 'trust',
  OMB_WIRING_TEST_DATABASE_URL: 'wiring',
  OMB_WORKFLOW_TEST_DATABASE_URL: 'workflow',
}

function derive(base: string, suffix: string): string {
  const parsed = new URL(base)
  const database = parsed.pathname.replace(/^\//, '')
  if (database.length === 0) return base
  parsed.pathname = `/${database}_${suffix}`
  return parsed.toString()
}

const base = process.env.OMB_TEST_DATABASE_URL
if (base !== undefined && base.trim().length > 0) {
  for (const [name, suffix] of Object.entries(AUXILIARY_SUFFIXES)) {
    const current = process.env[name]
    if (current !== undefined && current.trim().length > 0) continue
    process.env[name] = derive(base, suffix)
  }
}
