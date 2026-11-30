import { createRemoteJWKSet, jwtVerify } from 'jose';
import { random, challenge, same } from './oidc.mjs';
import { readBytes, validateSettings } from './qa.mjs';
import { checkPricingResponse } from './contract-checks.mjs';

const failureCodes = new Set(['invalid_grant', 'invalid_client', 'access_denied', 'invalid_request', 'invalid_scope',
  'temporarily_unavailable', 'server_error', 'token_revoked', 'bad_refresh_token', 'invalid_token', 'insufficient_scope', 'not_a_member']);
const failure = message => Object.assign(new Error(message), { safe: true });
const step = (run, name, status, detail) => {
  run.steps.push({ name, status, detail, time: new Date().toISOString() });
  run.steps = run.steps.slice(-120);
};

export function createLoginTester({ origin, issuer, backchannelIssuer = issuer, qa, accessClaims,
  fetcher = (...args) => fetch(...args) }) {
  const store = qa.store;
  const callback = origin + '/qa/oauth/callback';
  const jwks = createRemoteJWKSet(new URL(backchannelIssuer + '/protocol/openid-connect/certs'), { timeoutDuration: 5000 });
  const locks = new Set();
  const present = (id, run) => ({ id, client: run.client, mode: run.mode, phase: run.phase, steps: run.steps,
    profile: run.profile ?? null, accessExpiresAt: run.accessExpiresAt ?? null,
    hasRefreshToken: !!run.tokens?.refresh_token, canUseToken: !!run.tokens?.access_token,
    canLogout: !!run.tokens?.id_token, callback, contractChecks: run.contractChecks ?? [],
    prices: run.prices ?? [] });
  const endpoint = (run, name) => run.mode === 'proxy' ? origin + '/oauth/' + name
    : backchannelIssuer + '/protocol/openid-connect/' + (name === 'refresh' ? 'token' : name);
  async function http(url, init = {}) {
    const started = performance.now();
    try {
      const res = await fetcher(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(8000) });
      const text = (await readBytes(res.body, 1024 * 1024)).toString();
      let body;
      try { body = JSON.parse(text); } catch {}
      return { status: res.status, headers: Object.fromEntries(res.headers), text, body, durationMs: performance.now() - started };
    } catch { throw failure('Request timed out or the service could not be reached. Wake both Render services and retry.'); }
  }
  const errorFor = (res, label) => failure(`${label}: HTTP ${res.status}`
    + (failureCodes.has(res.body?.error) ? ` (${res.body.error})` : ' — unexpected response'));
  function parameters(run, grant, url, body, headers) {
    for (const rule of run.parameters.filter(rule => rule.grants.includes(grant))) {
      if (rule.where === 'query') url.searchParams.set(rule.name, rule.value);
      else if (rule.where === 'body') body.set(rule.name, rule.value);
      else headers[rule.name] = rule.value;
    }
  }
  async function grant(run, fields) {
    const body = new URLSearchParams(fields);
    const headers = {};
    if (run.auth === 'basic') {
      const encode = value => new URLSearchParams({ v: value }).toString().slice(2);
      headers.authorization = 'Basic ' + Buffer.from(encode(run.client) + ':' + encode(run.secret)).toString('base64');
    } else {
      body.set('client_id', run.client);
      if (run.auth === 'post') body.set('client_secret', run.secret);
    }
    const url = new URL(endpoint(run, fields.grant_type === 'refresh_token' && run.separateRefresh ? 'refresh' : 'token'));
    parameters(run, fields.grant_type, url, body, headers);
    const res = await http(url, { method: 'POST', headers, body });
    const tokens = res.body;
    if (res.status !== 200 || !tokens || Array.isArray(tokens) || tokens.error) throw errorFor(res, 'Token exchange');
    if (typeof tokens.access_token !== 'string' || !tokens.access_token || tokens.access_token.length > 32768
        || typeof tokens.token_type !== 'string' || tokens.token_type.toLowerCase() !== 'bearer'
        || (tokens.refresh_token !== undefined && (typeof tokens.refresh_token !== 'string' || tokens.refresh_token.length > 32768))) {
      throw failure('Invalid token response: expected a Bearer access token within 32 KiB.');
    }
    const claims = await accessClaims(await qa.resolveToken(tokens.access_token));
    if (claims.azp !== run.client || (run.subject && claims.sub !== run.subject)) throw failure('Token identity or client changed.');
    return { tokens, claims };
  }
  async function identity(run, tokens, claims, nonce) {
    if (typeof tokens.id_token !== 'string' || tokens.id_token.length > 32768) throw failure('Missing or invalid ID token.');
    const { payload } = await jwtVerify(tokens.id_token, jwks, {
      issuer, audience: run.client, algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat'],
    });
    if (payload.sub !== claims.sub || (nonce && !same(payload.nonce, nonce))
        || (payload.azp !== undefined && payload.azp !== run.client)
        || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== run.client)) {
      throw failure('ID token subject, audience or nonce did not match this login.');
    }
  }
  async function authenticatedGet(run, url) {
    return http(url, { headers: { authorization: 'Bearer ' + run.tokens.access_token } });
  }
  async function checks(run) {
    run.profile = null;
    run.prices = [];
    run.contractChecks = [];
    const info = await authenticatedGet(run, endpoint(run, 'userinfo'));
    step(run, 'Userinfo', info.status === 200 && info.body?.sub === run.subject ? 'pass' : 'fail',
      `HTTP ${info.status}; subject ${info.body?.sub === run.subject ? 'matches' : 'does not match'}`);
    const me = await authenticatedGet(run, origin + '/api/v1/me');
    const customer = me.body?.customer;
    const own = me.status === 200 && customer?.id === run.subject;
    step(run, 'Customer lookup', own ? 'pass' : 'fail', `HTTP ${me.status}; customer ${own ? 'matches login' : 'could not be verified'}`);
    if (own) run.profile = { id: run.subject, name: typeof customer.name === 'string' ? customer.name.slice(0, 254) : '',
      email: typeof customer.email === 'string' ? customer.email.slice(0, 254) : null, tier: customer.tier ?? 'Standard' };
    const ids = ['SKU-1001', 'SKU-1002', 'missing-review-product'];
    const price = await authenticatedGet(run, origin + '/api/v1/realtime/member-prices?' + new URLSearchParams({ item_ids: ids.join(',') }));
    run.prices = [];
    if (own && !customer.tier) {
      run.contractChecks = [{ name: 'Standard membership', status: price.status === 403 && price.body?.error === 'not_a_member' ? 'pass' : 'fail',
        detail: `HTTP ${price.status}; Standard shoppers should receive 403 not_a_member` }];
    } else {
      run.contractChecks = checkPricingResponse(price, ids, own ? customer.tier : null);
      if (Array.isArray(price.body?.data)) run.prices = price.body.data.slice(0, 10)
        .filter(x => typeof x?.item_id === 'string' && typeof x.member_price === 'number')
        .map(x => ({ item_id: x.item_id.slice(0, 64), member_price: x.member_price, currency: typeof x.currency === 'string' ? x.currency.slice(0, 3) : null }));
    }
    step(run, 'Pricing contract', run.contractChecks.every(c => c.status === 'pass') ? 'pass' : 'fail', `HTTP ${price.status}; see contract checks`);
    const loyalty = await authenticatedGet(run, origin + '/api/v1/customers/' + encodeURIComponent(run.subject) + '/loyalty');
    step(run, 'Own loyalty', loyalty.status === 200 && typeof loyalty.body?.points === 'number' && typeof loyalty.body?.tier === 'string' ? 'pass' : 'fail', `HTTP ${loyalty.status}`);
    const forbidden = await authenticatedGet(run, origin + '/api/v1/customers/not-this-customer/loyalty');
    step(run, 'Other customer blocked', forbidden.status === 403 ? 'pass' : 'fail', `HTTP ${forbidden.status}; expected 403`);
    const anonymous = await http(origin + '/api/v1/realtime/member-prices?item_ids=SKU-1001');
    step(run, 'Anonymous pricing blocked', anonymous.status === 401 ? 'pass' : 'fail', `HTTP ${anonymous.status}; expected 401`);
  }
  async function get(id, browser) {
    const run = browser && typeof id === 'string' ? await store.run(id, browser) : null;
    if (!run) throw failure('Test run expired or belongs to another browser. Start a new login.');
    return run;
  }
  async function start(input, browser) {
    if (!input || !qa.validClient(input.client) || !['proxy', 'direct'].includes(input.mode)
        || !['basic', 'post', 'none'].includes(input.auth) || typeof input.pkce !== 'boolean'
        || !['default', 'google'].includes(input.provider) || !['login', 'sso'].includes(input.prompt)
        || (input.auth !== 'none' && (typeof input.secret !== 'string' || !input.secret || input.secret.length > 2048))) {
      throw failure('Choose a configured client, endpoint mode, authentication and login options. Confidential clients need their real secret.');
    }
    const run = { client: input.client, mode: input.mode, auth: input.auth, secret: input.auth === 'none' ? '' : input.secret,
      pkce: input.pkce, verifier: random(), nonce: random(), phase: 'awaiting-login', steps: [],
      separateRefresh: input.separateRefresh === true, parameters: validateSettings({ required: input.parameters ?? [] }).required };
    const id = random(), state = random();
    const url = new URL(run.mode === 'proxy' ? origin + '/oauth/authorize' : issuer + '/protocol/openid-connect/auth');
    url.search = new URLSearchParams({ response_type: 'code', client_id: run.client, redirect_uri: callback,
      scope: 'openid profile email loyalty.read' + (input.offline === true ? ' offline_access' : ''), state, nonce: run.nonce,
      ...(run.pkce ? { code_challenge: challenge(run.verifier), code_challenge_method: 'S256' } : {}),
      ...(input.prompt === 'login' ? { prompt: 'login' } : {}),
      ...(input.provider === 'google' ? { kc_idp_hint: 'google' } : {}) });
    parameters(run, 'authorize', url, new URLSearchParams(), {});
    step(run, 'Authorization started', 'pass', `${run.mode}; ${run.auth}; PKCE ${run.pkce ? 'S256' : 'off'}`);
    await store.createRun(id, browser, state, run);
    return { ...present(id, run), authorizationUrl: url.href };
  }
  async function callbackResult(url, browser) {
    if (!browser || url.searchParams.getAll('state').length !== 1) return { error: 'Missing browser binding or state. Return to the tester and start again.' };
    const entry = await store.takeRun(url.searchParams.get('state'), browser);
    if (!entry) return { error: 'State did not match, was already used, or expired. Return to the tester.' };
    const { id, data: run } = entry;
    try {
      if (url.searchParams.has('iss') && (url.searchParams.getAll('iss').length !== 1 || url.searchParams.get('iss') !== issuer)) throw failure('Callback issuer mismatch.');
      if (run.phase === 'logging-out') {
        if (url.searchParams.has('error')) throw failure('The identity provider rejected logout.');
        step(run, 'Provider logout returned', 'pass', 'Logout returned with the matching state. Test an SSO login to confirm the session ended.');
        run.phase = 'signed-out';
      } else {
        step(run, 'Callback state', 'pass', 'One-time state and browser binding verified');
        if (url.searchParams.has('error')) throw failure(failureCodes.has(url.searchParams.get('error')) ? `Login returned ${url.searchParams.get('error')}` : 'Identity provider declined login.');
        const code = url.searchParams.get('code');
        if (url.searchParams.getAll('code').length !== 1 || !code || code.length > 4096) throw failure('Callback did not contain a valid code.');
        const { tokens, claims } = await grant(run, { grant_type: 'authorization_code', code, redirect_uri: callback,
          ...(run.pkce ? { code_verifier: run.verifier } : {}) });
        await identity(run, tokens, claims, run.nonce);
        run.subject = claims.sub;
        run.accessExpiresAt = claims.exp;
        run.tokens = tokens;
        delete run.verifier; delete run.nonce;
        run.phase = 'authenticated';
        step(run, 'Code exchange and identity', 'pass', 'Access token, ID token signature, issuer, audience and nonce verified');
        step(run, 'Refresh token supplied', tokens.refresh_token ? 'pass' : 'warn', tokens.refresh_token ? 'Stored on the server' : 'No refresh token returned');
        await checks(run);
      }
    } catch (error) {
      step(run, 'Login / logout check', 'fail', error.safe ? error.message : 'Token validation or test storage failed. No credentials were exposed.');
      if (!run.tokens) { run.phase = 'failed'; delete run.secret; delete run.verifier; delete run.nonce; }
    }
    await store.updateRun(id, run);
    return { id };
  }
  async function action(id, browser, action) {
    if (locks.has(id)) throw failure('Another test action is running. Wait for it to finish.');
    locks.add(id);
    try {
      if (action === 'clear') {
        if (typeof id === 'string' && browser) await store.clearRun(id, browser);
        return { cleared: true };
      }
      const run = await get(id, browser);
      if (run.phase !== 'authenticated' || !run.tokens) throw failure('Complete a login before running this action.');
      if (action === 'logout') {
        if (!run.tokens.id_token) throw failure('This test session has no ID token for provider logout.');
        const state = random(), ticket = random();
        await store.armRun(id, state);
        run.logoutState = state; run.logoutTicket = ticket;
        run.phase = 'logout-ready';
        await store.updateRun(id, run);
        return { url: origin + '/qa/oauth/logout?' + new URLSearchParams({ run: id, ticket }) };
      }
      try {
        if (action === 'refresh') {
          if (!run.tokens.refresh_token) throw failure('No refresh token was returned. Start a new login with normal token responses.');
          const { tokens, claims } = await grant(run, { grant_type: 'refresh_token', refresh_token: run.tokens.refresh_token });
          if (tokens.id_token) await identity(run, tokens, claims);
          run.tokens = { ...run.tokens, ...tokens };
          run.accessExpiresAt = claims.exp;
          step(run, 'Refresh grant', 'pass', 'New access token verified; subject is unchanged');
        } else if (action !== 'checks') throw failure('Unknown test action.');
        await checks(run);
      } catch (error) { step(run, action, 'fail', error.safe ? error.message : 'Token validation or test request failed.'); }
      await store.updateRun(id, run);
      return present(id, run);
    } finally { locks.delete(id); }
  }
  async function logout(url, browser) {
    const id = url.searchParams.get('run');
    if (locks.has(id)) throw failure('Another action is running.');
    locks.add(id);
    try {
      const run = await get(id, browser);
      if (run.phase !== 'logout-ready' || !same(run.logoutTicket, url.searchParams.get('ticket'))) throw failure('Logout link expired.');
      const target = new URL(issuer + '/protocol/openid-connect/logout');
      target.search = new URLSearchParams({ client_id: run.client, id_token_hint: run.tokens.id_token,
        post_logout_redirect_uri: callback, state: run.logoutState });
      run.phase = 'logging-out';
      delete run.tokens; delete run.secret; delete run.logoutTicket; delete run.logoutState;
      step(run, 'Local test credentials cleared', 'pass', 'Waiting for Keycloak logout to return');
      await store.updateRun(id, run);
      return target.href;
    } finally { locks.delete(id); }
  }
  return { start, callbackResult, action, logout, get: async (id, browser) => present(id, await get(id, browser)) };
}
