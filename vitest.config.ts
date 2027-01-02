import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The devnet harness and mcp/ take the SDK by its name, which is dist/ outside the tests.
  resolve: { alias: [{ find: /^@cerebral\/sdk$/, replacement: fileURLToPath(new URL('./src/index.ts', import.meta.url)) }] },
  test: {
    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts', 'mcp/src/**/*.test.ts', 'examples/**/*.test.ts'],
    environment: 'node',
  },
});
