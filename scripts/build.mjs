// Bundles the server into dist/. Packages stay in node_modules, so "npm ci --omit=dev" is all a server needs besides this.
import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import path from 'node:path';

const root = path.dirname(import.meta.dirname);
rmSync(path.join(root, 'dist'), { recursive: true, force: true });
await build({
  absWorkingDir: root, entryPoints: ['src/server.ts', 'src/migrate.ts', 'src/audit.ts'], outdir: 'dist', bundle: true, splitting: true,
  platform: 'node', target: 'node22', format: 'esm', packages: 'external', alias: { '@app/money': './src/shared/money/index.ts', '@app/contract': './src/shared/contract/index.ts' },
  sourcemap: true, minifySyntax: true, logLevel: 'info',
});
