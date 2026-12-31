# Expense Manager API

Fastify, TypeScript and PostgreSQL. It serves the app in `../expense-frontend` and lets Nexus read the app's users.

## Run it

You need Node 22.13 or later. PostgreSQL comes with the packages.

```
npm install
npm run dev      # PostgreSQL on 5435 and the API on 4003. Makes .env the first time.
npm run demo     # in a second terminal: example people and groups
```

`npm run check` runs the type-check, the linter and every test. `npm run bench` measures the API with 150,000 expenses.

## How it is built

| Folder | What is in it |
| --- | --- |
| `src/shared/money` | All money sums: splits, rates, balances, debts, the calculator. Whole minor units (bigint), never floating point. |
| `src/shared/contract` | What travels between app and server, and the rules both enforce. |
| `src/routes`, `src/services` | The API, and the work behind it. |
| `drizzle/` | Migrations. Change `src/db/schema.ts`, then `npm run db:generate -- --name what-changed`. |

`src/shared` is copied into the frontend. After changing it, run `npm run sync:shared` in `expense-frontend`. Its checks fail when the two copies differ.

- **Balances are running totals.** Saving an expense changes them by the difference, in the same transaction, while the group's row is locked. Reading a balance never reads the history. A daily job compares them with the expenses, and `npm run audit -- --fix` repairs a wrong one.
- **Every ID is made by the app**, so a request that is sent twice is saved once. Edits carry the version they started from. A stale one gets 409 with the current record.
- **Lists are paged** by position (`before`), not by page number, so page 1,000 costs the same as page 1.
- **Several processes can run at once.** Limits, live updates and job locks all go through PostgreSQL.
- **Future-dated expenses** count from their date in the group's time zone.

Known limits: in a group with 100,000 expenses, a text search takes about 0.7 seconds and converting the whole group to another currency takes about 40 seconds.

## Dev and prod

| | Settings | Port | Start it | Database |
| --- | --- | --- | --- | --- |
| dev, on your computer | `.env` | 4003 | `npm run dev` | Comes with the project, updates itself |
| dev, as on the server | `.env.dev` | 4004 | `npm run build`, then `npm run start:dev` | Its own, `npm run migrate:dev` |
| prod | `.env.prod` | 4003 | `npm run build`, then `npm run start:prod` | Its own, `npm run migrate:prod` |

Copy `.env.dev.example` or `.env.prod.example` to make the file. These files never go into git. On the server each one has its own checkout, where the file is just called `.env`. The dev server is on the internet, so it follows the same safety rules as prod.

A deleted group can be brought back for 90 days (`LIMITS.restoreDays`). A daily job then erases it with everything in it, receipt photos too.

## Settings

`.env.example` lists them all. Only `APP_SECRET` is needed in development.

| Setting | Without it |
| --- | --- |
| `MESSAGING_API_KEY` | Development sends no SMS and every code is 123456. Production has no phone sign-in. |
| `NEXUS_APP_API_KEY`, `ADMIN_SERVICE_TOKEN` | No version control, no usage figures, and Nexus cannot read users. |
| `SMTP_URL` | Password reset links are printed in the console in development, and are not sent in production. |
| `IMAGEKIT_PRIVATE_KEY`, `IMAGEKIT_URL_ENDPOINT` | Receipt photos are kept in `UPLOAD_DIR` on this server. Ones already there stay readable after ImageKit is set up. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | No Google button. |
| `FIREBASE_SERVICE_ACCOUNT` | Notifications stay inside the app and do not reach phones. |

## Production

Fill in `.env.prod.example` (or `.env.dev.example`) as `.env` in the checkout on the server. Migrations never run by themselves there: `npm run migrate` applies them, and `node dist/migrate.js --check` shows what is waiting. Serve the API and the web app from the same site (such as `app.example.com` and `api.example.com`), or the web app cannot stay signed in.

`scripts/deploy.sh --env dev` or `--env prod` deploys the pushed branch (`scripts/deploy.cmd` on Windows asks which). The server folders, ports and Node are in `scripts/deploy.config.sh`, copied from the example beside it. `scripts/connect-nexus.sh`, run on the server, registers the app in Nexus.
