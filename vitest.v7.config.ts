import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/v7/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // PG 套件的独立库从 OMB_TEST_DATABASE_URL 派生，避免并行 worktree 复用固定名脏库。
    setupFiles: ['tests/v7/setup-db-env.ts'],
  },
})
