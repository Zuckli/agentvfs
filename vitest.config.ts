import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@agentvfs/core': path.resolve(rootDir, 'packages/core/src/index.ts'),
      '@agentvfs/provider-fs': path.resolve(rootDir, 'packages/provider-fs/src/index.ts'),
      '@agentvfs/sandbox': path.resolve(rootDir, 'packages/sandbox/src/index.ts'),
      '@agentvfs/tools': path.resolve(rootDir, 'packages/tools/src/index.ts'),
      '@agentvfs/mcp': path.resolve(rootDir, 'packages/mcp/src/index.ts'),
      agentvfs: path.resolve(rootDir, 'packages/agentvfs/src/index.ts'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15_000,
  },
});
