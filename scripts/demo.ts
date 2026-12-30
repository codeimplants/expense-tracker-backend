import { PASSWORD, seed } from './seed';

const api = process.env.API_URL ?? 'http://localhost:4003';
try {
  const added = await seed(api);
  console.log(added ? 'Demo data loaded.' : 'The demo data is already there.');
  console.log(`Sign in as asha@example.com, ben@example.com or chitra@example.com. Password: ${PASSWORD}`);
} catch (e) {
  console.error(e instanceof TypeError ? `The API did not answer at ${api}. Run "npm run dev" first, then this in a second terminal.` : e);
  process.exitCode = 1;
}
