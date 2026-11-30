import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createQa, validateSettings, switchOptions } from '../src/qa.mjs';
import { openStore } from '../src/store.mjs';

const client = 'brandstore-broker';
const other = 'brandstore-broker-public';
const issuer = 'http://localhost:8180/realms/ramble-club';
const origin = 'http://localhost:4180';
const secret = 'do-not-log-this-secret';
const jwt = 'fixture-jwt-do-not-log';
const callback = 'http://localhost:5020/oauth/callback/ramble-demo';
const basic = 'Basic ' + Buffer.from(client + ':' + secret).toString('base64');
const standard = { access_token: jwt, refresh_token: 'refresh-private', expires_in: 60, token_type: 'Bearer' };
const parse = result => JSON.parse(result.body);
const generate = (t, overrides = {}) => {
  const db = openStore(':memory:', issuer, true);
  t.after(db.close);
  const calls = [], waits = [];
  const qa = createQa({ origin, issuer, store: db.qa, password: 'local-test-only',
    accessClaims: async token => {
      assert.equal(token, jwt);
      return { azp: client, iat: 99, exp: Math.floor(Date.now() / 1000) + 60 };
    },
    wait: async ms => { waits.push(ms); },
    clock: () => 100000,
    fetcher: async (url, init) => {
      calls.push({ url, ...init });
      if (url.includes('openid-configuration')) return Response.json({ issuer, jwks_uri: issuer + '/certs' });
      if (url.includes('/userinfo')) return Response.json({ sub: 'shopper' });
      return Response.json(standard);
    }, ...overrides });
  const configure = (switches, required = [], id = client) => qa.store.save(id, validateSettings({ switches, required }));
  const send = (path, { method = 'GET', headers = {}, body, signal } = {}) =>
    qa.proxy(Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(body)]), { method, headers }), new URL(path, origin), signal);
  const authorize = (fields = {}) => send('/oauth/authorize?' + new URLSearchParams({
    client_id: client, redirect_uri: callback, response_type: 'code', code_challenge: 'example', state: 'test-state', ...fields,
  }));
  const token = (grant = 'authorization_code', options = {}) => send(options.path ?? '/oauth/token', {
    method: 'POST', headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(options.noBasic ? {} : { authorization: basic }), ...options.headers,
    },
    body: options.body ?? new URLSearchParams({ grant_type: grant,
      ...(grant === 'refresh_token' ? { refresh_token: 'refresh-private' } : { code: 'code-private', code_verifier: 'pkce-private' }),
    }).toString(),
  });
  return { qa, configure, send, authorize, token, calls, waits };
};

test('pass-through preserves query, form bytes, Basic auth, status and response bytes', async t => {
  const response = '{"error":"invalid_client","error_description":"upstream text"}';
  const f = generate(t, { fetcher: async (_url, init) => {
    assert.equal(init.headers.authorization, basic);
    assert.equal(init.body.toString(), 'grant_type=authorization_code&code=encoded%2B%20value');
    assert.equal(init.redirect, 'manual');
    return new Response(response, { status: 401, headers: { 'content-type': 'application/json', 'www-authenticate': 'Basic realm="fixture"' } });
  } });
  const query = '?client_id=' + client + '&redirect_uri=' + encodeURIComponent(callback) + '&state=a%20b&response_type=code';
  assert.equal((await f.send('/oauth/authorize' + query)).headers.location, issuer + '/protocol/openid-connect/auth' + query);
  const result = await f.token('authorization_code', { body: 'grant_type=authorization_code&code=encoded%2B%20value' });
  assert.equal(result.status, 401);
  assert.equal(result.body.toString(), response);
  assert.equal(result.headers['www-authenticate'], 'Basic realm="fixture"');
  assert.equal((await f.token('authorization_code', { path: '/oauth/refresh' })).status, 400);
});

test('discovery preserves issuer and JWKS; userinfo forwards the bearer and returns actual response', async t => {
  const f = generate(t);
  const doc = parse(await f.send('/.well-known/openid-configuration'));
  assert.equal(doc.issuer, issuer);
  assert.equal(doc.jwks_uri, issuer + '/certs');
  assert.equal(doc.token_endpoint, origin + '/oauth/token');
  assert.equal(doc.authorization_endpoint, origin + '/oauth/authorize');
  assert.equal(doc.userinfo_endpoint, origin + '/oauth/userinfo');
  assert.deepEqual(parse(await f.send('/oauth/userinfo', { headers: { authorization: 'Bearer ' + jwt } })), { sub: 'shopper' });
  assert.equal(f.calls.at(-1).headers.authorization, 'Bearer ' + jwt);
});

for (const error of switchOptions.login_error) test('authorize login_error ' + error, async t => {
  const f = generate(t);
  f.configure({ login_error: error });
  const result = await f.authorize();
  const location = new URL(result.headers.location);
  assert.equal(result.status, 302);
  assert.equal(location.origin + location.pathname, callback);
  assert.equal(location.searchParams.get('error'), error);
  assert.equal(location.searchParams.get('state'), 'test-state');
  const rejected = await f.authorize({ redirect_uri: 'https://unregistered.example/oauth/callback/demo' });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.headers.location, undefined);
  assert.equal((await f.authorize({ client_id: 'unknown' })).status, 400);
});

test('wrong_state changes state and redirects with a synthetic code', async t => {
  const f = generate(t);
  f.configure({ wrong_state: true });
  const location = new URL((await f.authorize()).headers.location);
  assert.notEqual(location.searchParams.get('state'), 'test-state');
  assert.ok(location.searchParams.has('code'));
});

for (const [choice, status, error] of [['invalid_grant', 400, 'invalid_grant'], ['invalid_client', 401, 'invalid_client'], ['500', 500, 'server_error']]) {
  test('token_error ' + choice + ' affects code only', async t => {
    const f = generate(t);
    f.configure({ token_error: choice });
    const result = await f.token();
    assert.equal(result.status, status);
    assert.equal(parse(result).error, error);
    assert.equal((await f.token('refresh_token')).status, 200);
  });
}

for (const choice of switchOptions.bad_response) test('bad_response ' + choice + ' affects code only', async t => {
  const f = generate(t);
  f.configure({ bad_response: choice });
  const result = await f.token();
  assert.equal(result.status, choice === 'redirect' ? 302 : 200);
  if (choice === 'redirect') assert.equal(result.headers.location, origin + '/health');
  else if (choice === 'html') assert.match(result.headers['content-type'], /text\/html/);
  else if (choice === 'json_list') assert.ok(Array.isArray(parse(result)));
  else if (choice === 'missing_token') assert.equal(parse(result).access_token, undefined);
  else assert.ok(parse(result).access_token.length > 32768);
  assert.deepEqual(parse(await f.token('refresh_token')), standard);
});

test('slow and no_refresh_token apply to both grants', async t => {
  const f = generate(t);
  f.configure({ slow: true, no_refresh_token: true });
  for (const grant of ['authorization_code', 'refresh_token']) {
    assert.equal(parse(await f.token(grant)).refresh_token, undefined);
  }
  assert.deepEqual(f.waits, [15000, 15000]);
});

test('opaque handles resolve for verified APIs and userinfo', async t => {
  const f = generate(t);
  f.configure({ opaque: true });
  for (const grant of ['authorization_code', 'refresh_token']) {
    const handle = parse(await f.token(grant)).access_token;
    assert.match(handle, /^ramble_opaque_/);
    assert.equal(await f.qa.resolveToken(handle), jwt);
    assert.equal(parse(await f.send('/oauth/userinfo', { headers: { authorization: 'Bearer ' + handle } })).sub, 'shopper');
    assert.equal(f.calls.at(-1).headers.authorization, 'Bearer ' + jwt);
    assert.ok(!JSON.stringify(await f.qa.store.list(client)).includes(handle));
  }
  assert.equal(await f.qa.resolveToken('ramble_opaque_unknown'), undefined);
});

for (const mode of switchOptions.expires_in) test('expires_in ' + mode, async t => {
  const f = generate(t);
  f.configure({ expires_in: mode });
  for (const grant of ['authorization_code', 'refresh_token']) {
    assert.equal(parse(await f.token(grant)).expires_in, { string: '60', number: 60, omit: undefined }[mode]);
  }
});
for (const [key, choice, status, code] of [
  ['refresh_dead', true, 400, 'invalid_grant'], ['refresh_custom', true, 400, 'token_revoked'],
  ['refresh_error_in_200', true, 200, 'bad_refresh_token'], ['refresh_invalid_client', true, 401, 'invalid_client'],
  ['refresh_down', '500', 500, 'server_error'], ['refresh_down', '503', 503, 'server_error'],
]) test(key + ' ' + choice, async t => {
  const f = generate(t);
  f.configure({ [key]: choice });
  assert.deepEqual(parse(await f.token()), standard);
  const response = await f.token('refresh_token', { path: '/oauth/refresh' });
  assert.equal(response.status, status);
  assert.equal(parse(response).error, code);
});
test('refresh_down slow queues only a refresh delay', async t => {
  const f = generate(t);
  f.configure({ refresh_down: 'slow' });
  await f.token();
  assert.equal(f.waits.length, 0);
  await f.token('refresh_token');
  assert.deepEqual(f.waits, [15000]);
});
test('failed credentials do not consume a single-use token; concurrent reuse passes once', async t => {
  let correct = false, calls = 0;
  const f = generate(t, { fetcher: async () => {
    calls++;
    return correct ? Response.json(standard) : Response.json({ error: 'invalid_client' }, { status: 401 });
  } });
  f.configure({ single_use: true });
  assert.equal((await f.token('refresh_token')).status, 401);
  correct = true;
  const [first, second] = await Promise.all([f.token('refresh_token'), f.token('refresh_token')]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 400);
  assert.equal(parse(second).error, 'invalid_grant');
  assert.equal(calls, 2);
});
for (const mode of switchOptions.userinfo_error) test('userinfo_error ' + mode, async t => {
  const f = generate(t);
  f.configure({ userinfo_error: mode });
  const response = await f.send('/oauth/userinfo', { headers: { authorization: 'Bearer ' + jwt } });
  assert.equal(response.status, Number(mode));
  assert.equal(f.calls.length, 0);
});
test('required parameters are enforced and stripped for each configured grant and location', async t => {
  const f = generate(t);
  f.configure({}, [
    { where: 'query', name: 'audience', value: 'required-audience', grants: ['authorize', 'authorization_code'] },
    { where: 'header', name: 'X-Test-Key', value: 'private-synthetic', grants: ['authorization_code'] },
    { where: 'body', name: 'custom', value: 'form-fixture', grants: ['refresh_token'] },
  ]);
  const missing = new URL((await f.authorize()).headers.location);
  assert.equal(missing.searchParams.get('error'), 'invalid_request');
  assert.equal(missing.searchParams.get('state'), 'test-state');
  const auth = new URL((await f.authorize({ audience: 'required-audience' })).headers.location);
  assert.equal(auth.searchParams.has('audience'), false);
  const input = { path: '/oauth/token?audience=required-audience' };
  assert.equal((await f.token('authorization_code', input)).status, 400);
  const code = await f.token('authorization_code', { ...input, headers: { 'x-test-key': 'private-synthetic' } });
  assert.equal(code.status, 200);
  assert.equal(f.calls.at(-1).headers['x-test-key'], undefined);
  assert.ok(!f.calls.at(-1).url.includes('audience'));
  assert.equal((await f.token('refresh_token')).status, 400);
  assert.equal((await f.token('refresh_token', {
    body: 'grant_type=refresh_token&refresh_token=refresh-private&custom=form-fixture',
  })).status, 200);
  assert.ok(!f.calls.at(-1).body.includes('custom'));
  assert.throws(() => validateSettings({ required: [{ where: 'header', name: 'authorization', value: 'x', grants: ['refresh_token'] }] }));
});
for (const [key, status, code] of [
  ['api_invalid_token', 401, 'invalid_token'], ['api_not_eligible', 403, 'not_a_member'],
  ['api_scope', 403, 'insufficient_scope'], ['lookup_error', 500, 'server_error'],
]) test(key + ' affects only the selected client', async t => {
  const f = generate(t);
  f.configure({ [key]: true });
  assert.deepEqual(await f.qa.apiFault(client, { iat: 99 }, true), { status, code, applied: [key] });
  assert.deepEqual(await f.qa.apiFault(other, { iat: 99 }, true), { applied: [] });
  if (key === 'lookup_error') assert.deepEqual(await f.qa.apiFault(client, { iat: 99 }, false), { applied: [] });
});
test('api_slow, api_cacheable, expire_now, and reset', async t => {
  const f = generate(t);
  f.configure({ api_slow: true, api_cacheable: true });
  assert.deepEqual((await f.qa.apiFault(client, { iat: 99 })).applied, ['api_cacheable', 'api_slow']);
  assert.deepEqual(f.waits, [5000]);
  f.qa.expire(client);
  assert.equal((await f.qa.apiFault(client, { iat: 100 })).status, 401);
  assert.equal((await f.qa.apiFault(client, { iat: 101 })).status, undefined);
  f.qa.store.reset(client);
  assert.deepEqual(await f.qa.apiFault(client, { iat: 99 }), { applied: [] });
});
test('request logs keep newest 200 per client and never persist request credential values', async t => {
  const f = generate(t);
  await f.token();
  await f.token('authorization_code', { noBasic: true, body: 'grant_type=authorization_code&client_id=' + client
    + '&client_secret=' + secret + '&code=code-private&code_verifier=pkce-private' });
  const entries = await f.qa.store.list(client);
  assert.deepEqual(entries.map(row => row.auth), ['client_secret_post', 'client_secret_basic']);
  assert.equal(entries[0].pkce, true);
  assert.ok(entries[0].bodyNames.includes('client_secret'));
  for (const value of [secret, basic, 'code-private', 'pkce-private', jwt]) assert.ok(!JSON.stringify(entries).includes(value));
  for (let i = 0; i < 205; i++) await f.qa.store.log(client, { i });
  assert.deepEqual((await f.qa.store.list(client)).map(row => row.i), Array.from({ length: 200 }, (_, i) => 204 - i));
  assert.deepEqual(await f.qa.store.list(other), []);
  f.qa.store.clear(client);
  assert.deepEqual(await f.qa.store.list(client), []);
});

test('a failed or stalled log write cannot replace or delay an upstream token response', async t => {
  const f = generate(t);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  t.mock.method(console, 'error', () => {});
  f.qa.store.log = async () => { await pending; throw new Error('log storage unavailable'); };
  const result = await Promise.race([f.token(), new Promise((_, reject) => setTimeout(() => reject(new Error('OAuth waited for logging')), 100))]);
  assert.equal(result.status, 200);
  assert.deepEqual(parse(result), standard);
  release(); await f.qa.flushLogs();
});

test('callback changes apply immediately, reject unapproved origins and survive switch reset', async t => {
  const f = generate(t);
  const first = 'http://localhost:5020/oauth/callback/app-one';
  const second = 'http://localhost:5020/oauth/callback/app-two';
  await f.qa.store.saveCallbacks(client, f.qa.validateCallbacks([first, second]));
  assert.equal((await f.authorize({ redirect_uri: first })).status, 302);
  assert.equal((await f.authorize({ redirect_uri: second })).status, 302);
  assert.equal((await f.authorize({ redirect_uri: callback })).status, 400);
  await f.qa.store.reset(client);
  assert.deepEqual(await f.qa.callbacks(client), [first, second]);
  await f.qa.store.saveCallbacks(client, [second]);
  assert.equal((await f.authorize({ redirect_uri: first })).status, 400);
  for (const value of ['https://evil.example/oauth/callback/app', first + '?x=1', first + '#hash', 'http://localhost:5020/oauth/callback/*', 'http://x@localhost:5020/oauth/callback/app']) {
    assert.throws(() => f.qa.validateCallbacks([value]));
  }
  assert.equal((await f.authorize({ redirect_uri: origin + '/qa/oauth/callback' })).status, 302);
});

test('expired switches stop applying without removing expire-now cutoff or callbacks', async t => {
  const f = generate(t);
  await f.qa.store.save(client, { switches: { token_error: 'invalid_grant' }, required: [], expiresAt: 99999 });
  await f.qa.expire(client);
  assert.equal((await f.token()).status, 200);
  assert.equal((await f.qa.settings(client)).expired, true);
  assert.equal((await f.qa.apiFault(client, { iat: 99 })).code, 'invalid_token');
  assert.throws(() => validateSettings({ durationMinutes: 0 }));
  assert.throws(() => validateSettings({ durationMinutes: 1441 }));
  assert.ok(validateSettings({ durationMinutes: 1 }).expiresAt > Date.now());
});
