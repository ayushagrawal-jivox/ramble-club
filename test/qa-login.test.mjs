import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createLoginTester } from '../src/qa-login.mjs';
import { openStore } from '../src/store.mjs';
import { pricesFor } from '../src/catalog.mjs';

const origin = 'https://shop.example.test';
const issuer = 'https://auth.example.test/realms/ramble-club';
const browser = 'browser-a', secret = 'private-client-secret';
const pair = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(pair.publicKey), kid: 'qa-key', alg: 'RS256' };
const options = { client: 'brandstore-broker', mode: 'proxy', auth: 'basic', secret, pkce: true, provider: 'google', prompt: 'login' };
async function fixture(t, overrides = {}) {
  const store = openStore(':memory:', issuer, true);
  t.after(store.close);
  const state = { subject: 'shopper-a', nonce: '', calls: [], tier: 'Gold', ...overrides };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(String(url.url ?? url).endsWith('/certs'));
    return Response.json({ keys: [jwk] });
  });
  const claims = () => ({ sub: state.subject, azp: options.client, exp: Math.floor(Date.now() / 1000) + 60 });
  const mintId = () => new SignJWT({ nonce: state.badNonce ? 'wrong' : state.nonce, azp: options.client })
    .setProtectedHeader({ alg: 'RS256', kid: 'qa-key' }).setIssuer(issuer).setAudience(options.client)
    .setSubject(state.subject).setIssuedAt().setExpirationTime('2m').sign(pair.privateKey);
  const qa = { store: store.qa, validClient: id => id === options.client, resolveToken: token => token === 'ramble_opaque_handle' ? 'access-private' : token };
  const tester = createLoginTester({ origin, issuer, qa, accessClaims: async token => {
    assert.equal(token, 'access-private'); return claims();
  }, fetcher: async (url, init) => {
    url = String(url); state.calls.push({ url, init });
    if (url.endsWith('/token') || url.endsWith('/refresh')) {
      if (state.tokenFailure) return state.tokenFailure();
      const refresh = init.body.get('grant_type') === 'refresh_token';
      return Response.json({ access_token: state.opaque ? 'ramble_opaque_handle' : 'access-private', token_type: 'Bearer',
        ...(!state.noRefresh ? { refresh_token: refresh ? 'refresh-rotated' : 'refresh-private' } : {}),
        ...(!refresh ? { id_token: await mintId() } : {}) });
    }
    if (url.endsWith('/userinfo')) return Response.json({ sub: state.infoMismatch ? 'wrong-user' : state.subject });
    if (url.endsWith('/api/v1/me')) return Response.json({ customer: { id: state.subject, name: 'QA Alice', email: 'alice@example.test', tier: state.tier } });
    if (url.includes('/loyalty')) return url.includes('not-this-customer')
      ? Response.json({ error: 'not_a_member' }, { status: 403 }) : Response.json({ points: 1250, tier: 'gold' });
    if (url.includes('member-prices')) {
      if (!init.headers?.authorization) return Response.json({ error: 'invalid_token' }, { status: 401 });
      // Mirrors the pricing API: a Standard shopper (tier null from /me) gets retail prices.
      const body = pricesFor(state.tier ?? 'Standard', ['SKU-1001', 'SKU-1002', 'missing-review-product']);
      if (state.wrongPrice) body.data[0].member_price = 1;
      return Response.json(body, { headers: { 'cache-control': 'no-store' } });
    }
    throw new Error('Unexpected fixture URL');
  } });
  const start = async (input = {}) => {
    const result = await tester.start({ ...options, ...input }, browser);
    const url = new URL(result.authorizationUrl);
    state.nonce = url.searchParams.get('nonce');
    const callback = new URL(origin + '/qa/oauth/callback?' + new URLSearchParams({ state: url.searchParams.get('state'), code: 'one-time-code', iss: issuer }));
    return { result, url, callback };
  };
  const login = async () => { const attempt = await start(); await tester.callbackResult(attempt.callback, browser); return attempt.result.id; };
  return { tester, state, store, start, login };
}

test('tester runs real request plumbing, checks identity/pricing, refreshes and never exposes credentials', async t => {
  const f = await fixture(t, { opaque: true });
  const attempt = await f.start({ separateRefresh: true });
  assert.equal(attempt.url.searchParams.get('kc_idp_hint'), 'google');
  assert.equal(attempt.url.searchParams.get('code_challenge_method'), 'S256');
  await f.tester.callbackResult(attempt.callback, browser);
  const run = await f.tester.get(attempt.result.id, browser);
  assert.equal(run.phase, 'authenticated');
  assert.ok(run.steps.every(s => s.status === 'pass'));
  assert.ok(run.contractChecks.every(s => s.status === 'pass'));
  assert.equal(run.profile.id, 'shopper-a');
  assert.equal(run.prices[0].member_price, 89.1);
  const tokenCall = f.state.calls.find(c => c.url.endsWith('/token'));
  assert.equal(tokenCall.init.headers.authorization, 'Basic ' + Buffer.from(options.client + ':' + secret).toString('base64'));
  assert.ok(tokenCall.init.body.get('code_verifier'));
  const refreshed = await f.tester.action(run.id, browser, 'refresh');
  assert.equal(refreshed.phase, 'authenticated');
  assert.ok(f.state.calls.some(c => c.url.endsWith('/oauth/refresh')));
  assert.equal((await f.store.qa.run(run.id, browser)).tokens.refresh_token, 'refresh-rotated');
  for (const value of [secret, 'refresh-private', 'access-private', 'ramble_opaque_handle', 'refresh-rotated', 'one-time-code']) assert.ok(!JSON.stringify(refreshed).includes(value));
});

for (const auth of ['post', 'none']) test('direct Keycloak flow supports ' + auth + ' client authentication', async t => {
  const f = await fixture(t);
  const attempt = await f.start({ mode: 'direct', auth, provider: 'default', prompt: 'sso' });
  assert.equal(attempt.url.pathname, '/realms/ramble-club/protocol/openid-connect/auth');
  assert.equal(attempt.url.searchParams.has('prompt'), false);
  assert.equal(attempt.url.searchParams.has('kc_idp_hint'), false);
  await f.tester.callbackResult(attempt.callback, browser);
  const run = await f.tester.get(attempt.result.id, browser);
  assert.equal(run.phase, 'authenticated');
  assert.ok(run.steps.every(s => s.status === 'pass'));
  const call = f.state.calls.find(c => c.url.endsWith('/token'));
  assert.equal(call.url, issuer + '/protocol/openid-connect/token');
  assert.equal(call.init.headers.authorization, undefined);
  assert.equal(call.init.body.get('client_id'), options.client);
  assert.equal(call.init.body.get('client_secret'), auth === 'post' ? secret : null);
});

test('callback is browser-bound, one-time, and rejects wrong state without consuming the valid attempt', async t => {
  const f = await fixture(t); const a = await f.start();
  assert.ok((await f.tester.callbackResult(a.callback, 'other-browser')).error);
  const wrong = new URL(a.callback); wrong.searchParams.set('state', 'wrong-state');
  assert.ok((await f.tester.callbackResult(wrong, browser)).error);
  assert.equal((await f.tester.callbackResult(a.callback, browser)).id, a.result.id);
  assert.ok((await f.tester.callbackResult(a.callback, browser)).error);
  await assert.rejects(f.tester.get(a.result.id, 'other-browser'));
});

test('invalid nonce cannot establish a test session', async t => {
  const f = await fixture(t, { badNonce: true }); const id = await f.login();
  const run = await f.tester.get(id, browser);
  assert.equal(run.phase, 'failed'); assert.equal(run.canUseToken, false);
  assert.equal((await f.store.qa.run(id, browser)).secret, undefined);
});

test('clearing a missing or expired run is idempotent and cannot clear another browser', async t => {
  const f = await fixture(t); const a = await f.start();
  await f.tester.action(a.result.id, 'other-browser', 'clear');
  assert.ok(await f.tester.get(a.result.id, browser));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 31 * 60000);
  await assert.rejects(f.tester.get(a.result.id, browser));
  assert.deepEqual(await f.tester.action(a.result.id, browser, 'clear'), { cleared: true });
  assert.deepEqual(await f.tester.action(a.result.id, browser, 'clear'), { cleared: true });
  t.mock.restoreAll();
  assert.equal(await f.store.qa.run(a.result.id, browser), null);
});

for (const [name, response] of [
  ['HTML', () => new Response('<html>error</html>')],
  ['JSON list', () => Response.json([])],
  ['missing access token', () => Response.json({ token_type: 'Bearer' })],
  ['oversized token', () => Response.json({ token_type: 'Bearer', access_token: 'x'.repeat(32769) })],
  ['redirect', () => new Response(null, { status: 302, headers: { location: origin } })],
  ['error in 200', () => Response.json({ error: 'bad_refresh_token' })],
]) test('tester reports token failure: ' + name, async t => {
  const f = await fixture(t, { tokenFailure: response }); const id = await f.login();
  const run = await f.tester.get(id, browser);
  assert.equal(run.phase, 'failed'); assert.ok(run.steps.some(s => s.status === 'fail')); assert.equal(run.canUseToken, false);
});

test('refresh subject mismatch fails and retains the original subject', async t => {
  const f = await fixture(t); const id = await f.login(); f.state.subject = 'other-user';
  const run = await f.tester.action(id, browser, 'refresh');
  assert.equal(run.steps.at(-1).status, 'fail'); assert.equal(run.profile.id, 'shopper-a');
});

test('userinfo mismatch and wrong membership prices are visible failures', async t => {
  const f = await fixture(t, { infoMismatch: true, wrongPrice: true }); const id = await f.login();
  const run = await f.tester.get(id, browser);
  assert.equal(run.steps.find(x => x.name === 'Userinfo').status, 'fail');
  assert.equal(run.contractChecks.find(x => x.name === 'Membership discount').status, 'fail');
});

test('Standard membership gets retail prices and missing refresh is a warning', async t => {
  const f = await fixture(t, { tier: null, noRefresh: true }); const id = await f.login();
  const run = await f.tester.get(id, browser);
  assert.equal(run.hasRefreshToken, false); assert.ok(run.contractChecks.every(c => c.status === 'pass'));
  assert.equal(run.contractChecks.find(c => c.name === 'Membership discount').detail, 'Standard: 0% discount');
  assert.equal(run.prices[0].member_price, 99);
  assert.equal(run.steps.find(s => s.name === 'Pricing contract').status, 'pass');
  assert.ok(run.steps.some(s => s.name === 'Refresh token supplied' && s.status === 'warn'));
});

test('logout uses a browser-bound one-use ticket, clears credentials and verifies return state', async t => {
  const f = await fixture(t); const id = await f.login();
  const launch = await f.tester.action(id, browser, 'logout');
  assert.ok(!launch.url.includes('id_token'));
  await assert.rejects(f.tester.logout(new URL(launch.url), 'other-browser'));
  const target = new URL(await f.tester.logout(new URL(launch.url), browser));
  assert.equal(target.pathname, '/realms/ramble-club/protocol/openid-connect/logout');
  const stored = await f.store.qa.run(id, browser);
  assert.equal(stored.tokens, undefined); assert.equal(stored.secret, undefined);
  await assert.rejects(f.tester.logout(new URL(launch.url), browser));
  const back = new URL(target.searchParams.get('post_logout_redirect_uri'));
  back.searchParams.set('state', target.searchParams.get('state'));
  await f.tester.callbackResult(back, browser);
  assert.equal((await f.tester.get(id, browser)).phase, 'signed-out');
});
