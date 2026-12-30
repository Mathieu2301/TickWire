import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [{ find: /^tickwire$/, replacement: fileURLToPath(new URL('./src/index.ts', import.meta.url)) }],
  },
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: process.env.TICKWIRE_LIVE ? [] : ['tests/live/**'],
    coverage: { include: ['src/**'] },
  },
});
