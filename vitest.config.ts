import { defineConfig, mergeConfig } from 'vitest/config'
import { sharedConfig } from './vitest.shared.ts'

// Repo-specific overrides. Shared defaults come from strutvane-tooling.
// - Tests run in `node` against real engines (node:sqlite and PGlite, in process): no SQL mocks.
//   MySQL and PostgreSQL servers run in `test/integration/` (`npm run test:integration`).
// - The ORM's connection and schema registry are process-wide, so files run one at a time.
export default mergeConfig(
  sharedConfig,
  defineConfig({
    test: {
      include: ['test/**/*.test.ts'],
      // Real servers in containers: `npm run test:integration` (vitest.integration.config.ts).
      exclude: ['test/integration/**', 'node_modules/**', 'dist/**'],
      fileParallelism: false,
      testTimeout: 30_000,
      hookTimeout: 30_000,
      coverage: {
        include: ['src/**/*.ts'],
        exclude: ['src/**/index.ts'],
      },
    },
  }),
)
