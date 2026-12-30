import { buildApp } from './app';
import { loadConfig } from './config';
import { ensureDatabase, migrateDb, openDb } from './db';
import { createServices } from './services';
import { startJobs } from './services/jobs';

const config = loadConfig();
// In production migrations are a separate, deliberate step: npm run migrate.
if (!config.production) await ensureDatabase(config.databaseUrl);
const { db, pool, close } = openDb(config.databaseUrl, config.dbPool);
if (!config.production) await migrateDb(db);
const services = createServices(config, db);
await services.bus.open();
const app = await buildApp(services);
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`API ready on ${config.apiUrl} (${config.appEnv})`);
if (config.production && !services.otp) console.warn('Phone sign-in is off: MESSAGING_API_KEY is not set.');
if (config.production && !services.mailer.configured) console.warn('Password reset emails are off: SMTP_URL is not set.');
if (config.production && !config.imageKit) console.warn('Photos are kept on this server: IMAGEKIT_PRIVATE_KEY is not set.');
if (!config.nexus) console.warn('Nexus is not connected: NEXUS_APP_API_KEY is not set.');
const stopJobs = config.jobs ? startJobs(services, pool) : () => {};
process.send?.('ready'); // tells PM2 that this process can take requests

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 10_000).unref();
    stopJobs();
    await app.close();
    await services.bus.close();
    await close();
    process.exit(0);
  });
}
