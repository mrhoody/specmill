import { defineConfig } from 'vitest/config'

// Each file boots real DSH profiles, so files run one at a time and get generous timeouts.
export default defineConfig({
  test: { include: ['tests/**/*.e2e.ts'], fileParallelism: false, testTimeout: 180_000, hookTimeout: 120_000 },
})
