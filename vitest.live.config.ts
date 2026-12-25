import { defineConfig } from 'vitest/config'
/** Tests that need a key and cost money. `pnpm test` never runs them. */
export default defineConfig({ test: { testTimeout: 300_000, hookTimeout: 120_000, include: ['test/live/*.test.ts'], reporters: ['verbose'] } })
