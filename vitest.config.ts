import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'edge-runtime',
    include: ['convex/**/*.test.ts'],
    // Locally, one worker per core starves the other worktrees and saves little: the longest file sets the pace.
    maxWorkers: process.env.CI ? undefined : 4,
  },
})
