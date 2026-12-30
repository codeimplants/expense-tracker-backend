import path from 'node:path';
import { defineConfig } from 'vitest/config';

const shared = (name: string) => path.resolve(import.meta.dirname, 'src/shared', name, 'index.ts');
export default defineConfig({
  resolve: { alias: { '@app/money': shared('money'), '@app/contract': shared('contract') } },
  test: { include: ['test/**/*.test.ts'], globalSetup: './test/global-setup.ts', maxWorkers: 4, testTimeout: 20_000, hookTimeout: 60_000 },
});
