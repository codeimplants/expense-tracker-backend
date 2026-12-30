// Runs a built file with the settings of one server: node scripts/with-env.mjs dev dist/server.js
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = path.dirname(import.meta.dirname);
const [name, file, ...rest] = process.argv.slice(2);
if (!existsSync(path.join(root, `.env.${name}`))) {
  console.error(`.env.${name} is missing. Copy .env.${name}.example to .env.${name} and fill it in.`);
  process.exit(1);
}
if (!existsSync(path.join(root, file))) {
  console.error('Run "npm run build" first.');
  process.exit(1);
}
const child = spawn(process.execPath, ['--enable-source-maps', file, ...rest], { cwd: root, stdio: 'inherit', env: { ...process.env, APP_ENV: name, NODE_ENV: 'production' } });
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
child.on('exit', (code) => process.exit(code ?? 1));
