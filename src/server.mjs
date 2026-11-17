import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createApp } from './app.mjs';
import { openPostgresStore } from './store.mjs';

const port = Number(process.env.PORT ?? 4180);
const origin = process.env.PUBLIC_ORIGIN ?? 'http://localhost:' + port;
const issuer = process.env.OIDC_ISSUER ?? 'http://localhost:8180/realms/ramble-club';
const qaPassword = process.env.ADMIN_PASSWORD || undefined;
const databaseUrl = process.env.STOREFRONT_DATABASE_URL;
const caFile = process.env.STOREFRONT_DATABASE_CA_FILE;
const storage = databaseUrl
  ? await openPostgresStore(databaseUrl, issuer, Boolean(qaPassword), caFile ? readFileSync(caFile, 'utf8') : undefined)
  : undefined;
const app = createApp({
  origin, issuer, backchannelIssuer: process.env.OIDC_BACKCHANNEL_ISSUER,
  clientId: process.env.OIDC_CLIENT_ID,
  clientSecret: process.env.OIDC_CLIENT_SECRET,
  audience: process.env.OIDC_AUDIENCE,
  database: process.env.SQLITE_PATH,
  storage,
  qaPassword,
  qaClients: process.env.QA_CLIENT_REDIRECTS ? JSON.parse(process.env.QA_CLIENT_REDIRECTS) : undefined,
  registrationEnabled: process.env.SELF_REGISTRATION_ENABLED === 'true',
  adminSubjects: (process.env.MEMBERSHIP_ADMIN_SUBJECTS ?? '').split(',').map(value => value.trim()).filter(Boolean),
});
const server = createServer({ requestTimeout: 12000 }, app.handler);
server.listen(port, process.env.BIND_HOST ?? '127.0.0.1', () => console.log('Ramble Club · ' + origin));
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => server.close(async () => {
    try { await app.close(); }
    catch { process.exitCode = 1; }
  }));
}
