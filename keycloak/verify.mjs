import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

const origin = process.env.PUBLIC_ORIGIN ?? 'http://localhost:4180';
const issuer = process.env.OIDC_ISSUER ?? 'http://localhost:8180/realms/ramble-club';
const identityOrigin = new URL(issuer).origin;
const browser = new Map();

function setCookies(headers, url) {
  const jar = browser.get(url.origin) ?? new Map();
  for (const value of headers.getSetCookie()) {
    const first = value.split(';', 1)[0];
    const index = first.indexOf('=');
    const name = first.slice(0, index), cookie = first.slice(index + 1);
    if (cookie) jar.set(name, cookie);
    else jar.delete(name);
  }
  browser.set(url.origin, jar);
}
async function request(input, options = {}) {
  const url = new URL(input, origin);
  assert.ok([origin, identityOrigin].includes(url.origin), 'Unexpected origin');
  const headers = new Headers(options.headers);
  const jar = browser.get(url.origin);
  if (jar?.size) headers.set('cookie', [...jar].map(([key, value]) => key + '=' + value).join('; '));
  const result = await fetch(url, { ...options, headers, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  setCookies(result.headers, url);
  return result;
}
const location = response => new URL(response.headers.get('location'), response.url);
async function finishLogout(route) {
  let next = await request(route, { method: 'POST', headers: { origin } });
  assert.equal(next.status, 303);
  assert.equal(location(next).origin, identityOrigin);
  next = await request(location(next));
  assert.ok([302, 303].includes(next.status), 'Keycloak did not complete sign-out');
  assert.equal(location(next).origin, origin);
  return location(next);
}
async function authenticate(startAt, fields, registration = false) {
  const start = await request(startAt);
  assert.equal(start.status, 303);
  const page = await request(location(start));
  assert.equal(page.status, 200);
  const html = await page.text();
  const form = [...html.matchAll(/<form\b[^>]*>/gi)]
    .map(match => match[0])
    .find(tag => tag.includes(registration ? 'id="kc-register-form"' : 'id="kc-form-login"'));
  const action = form?.match(/\baction="([^"]+)"/i)?.[1];
  assert.ok(action, 'Expected a Keycloak ' + (registration ? 'registration' : 'login') + ' form');
  const submit = new URL(action.replaceAll('&amp;', '&'), page.url);
  assert.equal(submit.origin, identityOrigin);
  const completed = await request(submit, { method: 'POST', body: new URLSearchParams(fields) });
  assert.ok([302, 303].includes(completed.status), 'Keycloak did not issue a callback');
  const callback = location(completed);
  assert.equal(callback.origin, origin);
  assert.equal(callback.pathname, '/auth/callback');
  const storefront = await request(callback);
  assert.equal(storefront.status, 303);
  assert.equal(location(storefront).pathname + location(storefront).search, '/');
  return (await request('/api/catalog')).json();
}
const signIn = (username, startAt = '/auth/login', password = 'ramble-demo-local') =>
  authenticate(startAt, { username, password, credentialId: '' });
const anonymous = await request('/api/catalog');
assert.equal(anonymous.status, 200);
assert.equal((await anonymous.json()).shopper, null);
assert.equal((await request('/api/v1/realtime/member-prices?item_ids=SKU-1001')).status, 401);
let next = '/auth/login';
for (const [username, name, memberPrice] of [['alice', 'Alice', 89.10], ['carol', 'Carol', 94.05], ['bob', 'Bob', null]]) {
  const catalog = await signIn(username, next);
  assert.equal(catalog.shopper.name, name + ' Demo');
  assert.equal(catalog.shopper.email, username + '@ramble.example');
  assert.equal(catalog.memberPrices?.find(item => item.item_id === 'SKU-1001')?.member_price ?? null, memberPrice);
  console.log(name + ': correct storefront pricing');
  if (username !== 'bob') next = await finishLogout('/auth/switch');
}
assert.equal((await finishLogout('/auth/logout')).pathname, '/');
assert.equal((await (await request('/api/catalog')).json()).shopper, null);
if (process.argv.includes('--refresh')) {
  const catalog = await signIn('alice');
  assert.equal(catalog.memberPrices[0].member_price, 89.10);
  console.log('Waiting 62 seconds for the configured access token to expire…');
  await new Promise(resolve => setTimeout(resolve, 62000));
  const renewed = await (await request('/api/catalog')).json();
  assert.equal(renewed.shopper.name, 'Alice Demo');
  assert.equal(renewed.memberPrices[0].member_price, 89.10);
  console.log('Alice: member access continued after the original access token expired');
}
if (process.argv.includes('--registration')) {
  const accounts = [];
  const password = 'Synthetic-' + randomBytes(16).toString('hex');
  for (const firstName of ['River', 'Taylor']) {
    browser.clear();
    const username = 'qa-' + randomBytes(6).toString('hex');
    const fields = { firstName, lastName: 'QA', username, email: username + '@example.test', password, 'password-confirm': password };
    const result = await authenticate('/auth/register', fields, true);
    assert.deepEqual(result.shopper, { name: firstName + ' QA', email: fields.email, tier: null });
    assert.equal(Object.hasOwn(result, 'memberPrices'), false);
    accounts.push({ ...fields, cookies: new Map(browser) });
  }
  for (const account of accounts) {
    browser.clear();
    for (const [key, value] of account.cookies) browser.set(key, value);
    const result = await (await request('/api/catalog')).json();
    assert.equal(result.shopper.email, account.email);
  }
  browser.clear();
  const result = await signIn(accounts[0].email, '/auth/login', password);
  assert.equal(result.shopper.email, accounts[0].email);
  console.log('Two newly registered shoppers saw only their own profiles; email sign-in worked.');
}
console.log('Keycloak smoke test passed.');
