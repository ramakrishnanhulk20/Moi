import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Nothing in this package touches the network: every check runs against files in the repository.
    testTimeout: 10_000,
  },
})
