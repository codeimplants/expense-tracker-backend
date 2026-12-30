// Starts PostgreSQL (5435) and the API (4003), and restarts the API when its code changes. Ctrl+C stops only what this started.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { DB_PORT, portOpen, root, startDb } from './db.mjs';

const envFile = path.join(root, '.env');
if (!existsSync(envFile)) {
  writeFileSync(envFile, `# Made by "npm run dev". See .env.example for everything else you can set.\nAPP_SECRET=${randomBytes(32).toString('base64url')}\n`);
  console.log('Created .env with a new secret.');
}
process.loadEnvFile(envFile);
// Migrations run by themselves here, so this must never use the settings of a real server.
if (process.env.APP_ENV === 'prod' || process.env.NODE_ENV === 'production') {
  console.error('"npm run dev" is for this computer only. Use "npm run start:dev" or "npm run start:prod" with the settings of a server.');
  process.exit(1);
}
const port = Number(process.env.PORT ?? 4003);
if (await portOpen(port)) {
  console.error(`Port ${port} is already in use. Stop the program using it, then run this again.`);
  process.exit(1);
}
const db = process.env.DATABASE_URL ? { stop: null } : await startDb();
console.log(process.env.DATABASE_URL ? 'Using the database in .env.' : `PostgreSQL ${db.stop ? 'started' : 'was already running'} on port ${DB_PORT}.`);

// Lets the web app be opened from a phone on the same Wi-Fi too.
const lan = Object.values(networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => `http://${i.address}:8083`);
const env = { ...process.env, EXTRA_ORIGINS: [process.env.EXTRA_ORIGINS, 'http://127.0.0.1:8083', ...lan].filter(Boolean).join(',') };
const child = spawn(process.execPath, [path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'watch', '--clear-screen=false', 'src/server.ts'], { cwd: root, stdio: 'inherit', env });

let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  if (child.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    else child.kill('SIGTERM');
  }
  await db.stop?.();
  process.exit(code);
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => void stop());
child.on('exit', (code) => void stop(code ?? 0));
