import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Unit tests never touch the network. Anything that needs Base Sepolia lives in scripts/.
    testTimeout: 10_000,
  },
})
