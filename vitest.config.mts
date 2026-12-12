import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    css: { include: [/player-bar\.css/] },
    include: ['tests/**/*.test.ts'],
    testTimeout: 10000
  }
})
