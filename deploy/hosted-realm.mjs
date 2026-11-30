import { readFileSync } from 'node:fs';

const realm = JSON.parse(readFileSync(new URL('../keycloak/realm.json', import.meta.url)));
const shop = '${PUBLIC_ORIGIN}';
const callback = '${QA_BROKER_CALLBACK}';

realm.sslRequired = 'all';
realm.registrationAllowed = false;
for (const client of realm.clients) {
  if (client.clientId === 'ramble-storefront') {
    client.redirectUris = [shop + '/auth/callback'];
    client.attributes['post.logout.redirect.uris'] = shop + '/##' + shop + '/auth/login';
  } else {
    client.redirectUris = [callback, shop + '/qa/oauth/callback'];
    client.attributes['post.logout.redirect.uris'] = shop + '/qa/oauth/callback';
    if (!client.publicClient) client.secret = '${RAMBLE_BROKER_CLIENT_SECRET}';
  }
}
for (const user of realm.users) {
  for (const credential of user.credentials ?? []) {
    if (credential.type === 'password') credential.value = '${RAMBLE_FIXTURE_PASSWORD}';
  }
}
process.stdout.write(JSON.stringify(realm, null, 2) + '\n');
