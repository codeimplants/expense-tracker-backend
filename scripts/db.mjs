// Runs PostgreSQL from the embedded-postgres package. Data stays in .data/, which is gitignored.
import EmbeddedPostgres from 'embedded-postgres';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** No pipes: the server would inherit them and keep the caller waiting for ever. */
const run = (file, args) =>
  new Promise((resolve, reject) => {
    const p = spawn(file, args, { stdio: 'ignore', windowsHide: true });
    p.once('error', reject);
    p.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`pg_ctl ${args[0]} ended with code ${code}`))));
  });
export const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DB_PORT = Number(process.env.DB_PORT ?? 5435);
const platform = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
const pgCtl = path.join(root, 'node_modules', '@embedded-postgres', `${platform}-${process.arch}`, 'native', 'bin', process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');

export const portOpen = (port) =>
  new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });

/** Starts the database, or reuses it when it is already running. `stop` is null when it was reused. */
export async function startDb({ port = DB_PORT, dir = path.join(root, '.data', 'postgres') } = {}) {
  if (await portOpen(port)) return { stop: null };
  mkdirSync(path.dirname(dir), { recursive: true });
  if (!existsSync(path.join(dir, 'PG_VERSION'))) {
    await new EmbeddedPostgres({
      databaseDir: dir, user: 'postgres', password: 'postgres', port, persistent: true, initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {},
    }).initialise();
  }
  // pg_ctl starts it separately from this process and stops it cleanly. That matters on Windows.
  await run(pgCtl, ['start', '-w', '-D', dir, '-l', `${dir}.log`, '-o', `-p ${port} -h 127.0.0.1`]).catch((e) => {
    throw new Error(`PostgreSQL did not start. See ${dir}.log\n${e.message}`);
  });
  return { stop: () => run(pgCtl, ['stop', '-w', '-m', 'fast', '-D', dir]) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { stop } = await startDb();
  console.log(stop ? `PostgreSQL is running on port ${DB_PORT}. Press Ctrl+C to stop.` : `PostgreSQL is already running on port ${DB_PORT}.`);
  if (stop) {
    setInterval(() => {}, 60_000); // keeps this process alive
    for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => { await stop(); process.exit(0); });
  }
}
