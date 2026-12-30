// Uses the development database server when it is running, and starts it when it is not.
export default async function setup() {
  // @ts-expect-error plain JavaScript helper
  const { startDb } = await import('../scripts/db.mjs');
  const { stop } = await startDb();
  return async () => { if (stop) await stop(); };
}
