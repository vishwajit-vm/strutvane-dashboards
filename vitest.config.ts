import { defineConfig, mergeConfig } from 'vitest/config'
import { sharedConfig } from './vitest.shared.ts'

// Repo-specific overrides. Shared defaults come from strutvane-tooling.
// - Tests run in `node` against real engines (node:sqlite and PGlite, in process): no SQL mocks.
// - The ORM's connection and schema registry are process-wide, so files run one at a time.
export default mergeConfig(
  sharedConfig,
  defineConfig({
    test: {
      globalSetup: ['test/support/run-hygiene.ts'],
      include: ['test/**/*.test.ts'],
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
