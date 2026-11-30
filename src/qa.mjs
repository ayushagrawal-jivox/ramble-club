import { readFileSync } from 'node:fs';
import { fingerprint } from './qa-store.mjs';
import { random, same } from './oidc.mjs';

const realm = JSON.parse(readFileSync(new URL('../keycloak/realm.json', import.meta.url)));
export const defaultQaClients = Object.fromEntries(realm.clients
  .filter(client => client.clientId.startsWith('brandstore-broker'))
  .map(client => [client.clientId, client.redirectUris.filter(url => !url.endsWith('/qa/oauth/callback'))]));
const boolean = Object.freeze([true]);
export const switchOptions = {
  login_error: ['access_denied', 'temporarily_unavailable', 'server_error'],
  wrong_state: boolean,
  token_error: ['invalid_grant', 'invalid_client', '500'],
  bad_response: ['html', 'json_list', 'missing_token', 'oversize_token', 'redirect'],
  slow: boolean,
  no_refresh_token: boolean,
  opaque: boolean,
  expires_in: ['number', 'string', 'omit'],
  refresh_dead: boolean,
  refresh_custom: boolean,
  refresh_error_in_200: boolean,
  refresh_invalid_client: boolean,
  refresh_down: ['500', '503', 'slow'],
  single_use: boolean,
  userinfo_error: ['401', '500'],
  api_invalid_token: boolean,
  api_not_eligible: boolean,
  api_scope: boolean,
  api_slow: boolean,
  api_cacheable: boolean,
  api_response: ['wrong_type', 'duplicate_id', 'missing_id', 'extra_id', 'empty_data', 'not_json'],
  lookup_error: boolean,
};
const knownErrors = new Set(['access_denied', 'temporarily_unavailable', 'server_error', 'invalid_request',
  'invalid_grant', 'invalid_client', 'invalid_scope', 'invalid_token', 'unauthorized_client',
  'unsupported_grant_type', 'unsupported_response_type', 'token_revoked', 'bad_refresh_token',
  'insufficient_scope', 'not_a_member', 'not_found', 'upstream_unavailable', 'method_not_allowed']);
const reserved = new Set(('grant_type client_id client_secret redirect_uri code code_verifier code_challenge code_challenge_method'
  + ' response_type response_mode state scope nonce refresh_token access_token id_token request request_uri'
  + ' username password assertion client_assertion client_assertion_type'
  + ' authorization host content-type content-length cookie set-cookie proxy-authorization connection transfer-encoding'
  + ' upgrade te trailer expect keep-alive forwarded x-forwarded-for x-forwarded-host x-forwarded-proto __proto__ constructor prototype').split(' '));
const paramName = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;
const shared = '_shared';

export function validateSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a settings object.');
  const switches = value.switches ?? {};
  const required = value.required ?? [];
  if (!switches || typeof switches !== 'object' || Array.isArray(switches)) throw new Error('Invalid switches.');
  for (const [key, choice] of Object.entries(switches)) {
    if (!Object.hasOwn(switchOptions, key) || !switchOptions[key].includes(choice)) throw new Error('Invalid switch or value.');
  }
  if (!Array.isArray(required) || required.length > 20) throw new Error('Provide up to 20 required parameters.');
  const clean = required.map(rule => {
    if (!rule || typeof rule.name !== 'string' || !paramName.test(rule.name) || reserved.has(rule.name.toLowerCase())
      || typeof rule.value !== 'string' || rule.value.length > 1024 || /[\r\n]/.test(rule.value)
      || !['query', 'body', 'header'].includes(rule.where) || !Array.isArray(rule.grants) || !rule.grants.length
      || rule.grants.some(grant => !['authorize', 'authorization_code', 'refresh_token'].includes(grant))
      || (rule.grants.includes('authorize') && rule.where !== 'query')) {
      throw new Error('Invalid required parameter. Authorize rules must use the query.');
    }
    return { name: rule.where === 'header' ? rule.name.toLowerCase() : rule.name,
      value: rule.value, where: rule.where, grants: [...new Set(rule.grants)] };
  });
  const locations = clean.flatMap(rule => rule.grants.map(grant => [grant, rule.where, rule.name].join(':')));
  if (new Set(locations).size !== locations.length) throw new Error('Duplicate required parameter for a grant.');
  if (value.durationMinutes !== undefined && (!Number.isInteger(value.durationMinutes) || value.durationMinutes < 1 || value.durationMinutes > 1440)) {
    throw new Error('Switch duration must be 1 to 1440 minutes.');
  }
  return { switches, required: clean, ...(value.durationMinutes !== undefined
    ? { expiresAt: Date.now() + value.durationMinutes * 60000 } : {}) };
}
const names = params => [...new Set(params.keys())].sort().slice(0, 100);
const cleanError = code => knownErrors.has(code) ? code : null;
const json = (status, body, applied = [], headers = {}) => ({ status, body: Buffer.from(JSON.stringify(body)),
  headers: { 'content-type': 'application/json; charset=utf-8', ...headers }, code: cleanError(body.error), applied });
const authError = (status, code, applied = []) => json(status, { error: code }, applied);
const redirected = (location, applied = [], code = null) =>
  ({ status: 302, headers: { location }, body: Buffer.alloc(0), code, applied });
const parse = bytes => { try { return JSON.parse(bytes.toString()); } catch { return null; } };

export async function readBytes(stream, limit) {
  if (!stream) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new Error('Body too large.');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function allowedCallback(raw, entries) {
  let url;
  try { url = new URL(raw); } catch { return false; }
  if (url.username || url.password || url.hash || !['https:', 'http:'].includes(url.protocol)) return false;
  if (entries.includes(raw)) return true;
  return !url.search && url.href === raw && entries.some(entry => entry.endsWith('/*')
    && raw.startsWith(entry.slice(0, -1)) && /^[A-Za-z0-9_-]{1,128}$/.test(raw.slice(entry.length - 1)));
}

function clientAuth(header, form) {
  const body = form.getAll('client_id');
  const bodySecret = form.has('client_secret');
  if (!header) return { client: body.length === 1 ? body[0] : null, auth: bodySecret ? 'client_secret_post' : 'none' };
  const raw = /^Basic ([A-Za-z0-9+/]+=*)$/i.exec(header)?.[1];
  if (!raw) return { client: null, auth: 'other' };
  const decoded = Buffer.from(raw, 'base64').toString();
  const separator = decoded.indexOf(':');
  let id;
  try { if (separator > 0) id = decodeURIComponent(decoded.slice(0, separator).replaceAll('+', ' ')); } catch {}
  return { client: id && !bodySecret && body.length <= 1 && (!body.length || body[0] === id) ? id : null, auth: 'client_secret_basic' };
}

export function createQa({ origin, issuer, backchannelIssuer = issuer, clients = defaultQaClients, store,
  accessClaims, password, fetcher = (...args) => fetch(...args),
  wait = (ms, signal) => new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    if (signal?.aborted) done();
    else signal?.addEventListener('abort', done, { once: true });
  }), clock = Date.now }) {
  const registry = new Map(Object.entries(clients));
  const pending = new Map();
  const endpoint = name => backchannelIssuer + '/protocol/openid-connect/' + name;
  const settings = async client => {
    const config = await store.config(client);
    return config.expiresAt && config.expiresAt <= clock() ? { ...config, switches: {}, required: [], expired: true } : config;
  };
  const validClient = id => registry.has(id);
  const authorizeAdmin = value => same(/^Bearer (.+)$/.exec(value ?? '')?.[1], password);
  // Logging must never delay or replace an OAuth response after a code was consumed.
  let logTail = Promise.resolve(), queued = 0;
  const log = (client, details, status, code, applied = []) => {
    if (queued >= 1000) return Promise.resolve();
    queued++;
    const entry = { time: new Date(clock()).toISOString(), ...details, status, error: cleanError(code), applied };
    logTail = logTail.then(() => store.log(validClient(client) ? client : shared, entry))
      .catch(() => console.error('QA request log write failed.'))
      .finally(() => { queued--; });
    return logTail;
  };
  const callbacks = client => store.callbacks(client, registry.get(client));
  const testCallback = origin + '/qa/oauth/callback';
  const callbackOrigins = [...new Set([...registry.values()].flat().map(url => new URL(url).origin))];
  function validateCallbacks(value) {
    if (!Array.isArray(value) || value.length > 100) throw new Error('Provide at most 100 exact callback URLs.');
    return [...new Set(value.map(raw => {
      let url;
      try { url = new URL(raw); } catch { throw new Error('Invalid callback URL.'); }
      if (typeof raw !== 'string' || raw !== url.href || raw.length > 2048 || url.username || url.password || url.search || url.hash
          || !callbackOrigins.includes(url.origin) || !/^\/oauth\/callback\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname)
          || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'))) {
        throw new Error('Use an exact callback on an approved broker origin, ending in /oauth/callback/<appId>.');
      }
      return raw;
    }))];
  }
  const metadata = (req, url, overrides = {}) => ({ endpoint: url.pathname, grantType: null,
    auth: /^Bearer /i.test(req.headers.authorization ?? '') || req.headers['x-brand-token'] ? 'bearer' : 'none',
    pkce: false, queryNames: names(url.searchParams), bodyNames: [], headerNames: Object.keys(req.headers).sort().slice(0, 100),
    ...overrides,
  });
  const resolveToken = token => token && token.startsWith('ramble_opaque_')
    ? store.resolveOpaque(token) : token;

  async function upstream(url, { method = 'GET', headers = {}, body } = {}) {
    try {
      const response = await fetcher(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(8000) });
      const raw = await readBytes(response.body, 1024 * 1024);
      const responseHeaders = {};
      for (const name of ['content-type', 'cache-control', 'pragma', 'www-authenticate', 'location']) {
        const value = response.headers.get(name);
        if (value) responseHeaders[name] = value;
      }
      const payload = parse(raw);
      return { status: response.status, body: raw, headers: responseHeaders,
        code: cleanError(payload?.error), applied: [] };
    } catch {
      return authError(502, 'upstream_unavailable');
    }
  }

  function enforce(config, grant, query, form, headers) {
    const rules = (config.required ?? []).filter(rule => rule.grants.includes(grant));
    for (const rule of rules) {
      const present = rule.where === 'header' ? [headers[rule.name]]
        : (rule.where === 'query' ? query : form).getAll(rule.name);
      if (present.length !== 1 || present[0] !== rule.value) return { ok: false };
    }
    for (const rule of rules) {
      if (rule.where === 'header') delete headers[rule.name];
      else (rule.where === 'query' ? query : form).delete(rule.name);
    }
    return { ok: true, formChanged: rules.some(rule => rule.where === 'body'),
      queryChanged: rules.some(rule => rule.where === 'query') };
  }

  async function proxy(req, url, signal) {
    let client, details = metadata(req, url);
    const done = result => { void log(client, details, result.status, result.code, result.applied); return result; };
    if (url.pathname === '/.well-known/openid-configuration') {
      if (req.method !== 'GET') return done(authError(405, 'method_not_allowed'));
      const discovery = await upstream(backchannelIssuer + '/.well-known/openid-configuration');
      if (discovery.status !== 200) return done(discovery);
      const original = parse(discovery.body);
      if (!original || original.issuer !== issuer) return done(authError(502, 'upstream_unavailable'));
      return done(json(200, { ...original, authorization_endpoint: origin + '/oauth/authorize',
        token_endpoint: origin + '/oauth/token', userinfo_endpoint: origin + '/oauth/userinfo' }));
    }
    if (url.pathname === '/oauth/authorize') {
      if (req.method !== 'GET') return done(authError(405, 'method_not_allowed'));
      const query = new URLSearchParams(url.search);
      client = query.getAll('client_id').length === 1 ? query.get('client_id') : null;
      details.pkce = query.has('code_challenge');
      const target = issuer + '/protocol/openid-connect/auth';
      const config = validClient(client) ? await settings(client) : {};
      const reply = (fields, applied, code) => {
        const location = new URL(query.get('redirect_uri'));
        for (const [name, value] of Object.entries(fields)) location.searchParams.set(name, value);
        if (query.has('state')) location.searchParams.set('state', applied[0] === 'wrong_state' ? random() : query.get('state'));
        else if (applied[0] === 'wrong_state') location.searchParams.set('state', random());
        location.searchParams.set('iss', issuer);
        return redirected(location.href, applied, code);
      };
      if (!validClient(client) || query.getAll('redirect_uri').length !== 1
          || !(query.get('redirect_uri') === testCallback || allowedCallback(query.get('redirect_uri'), await callbacks(client)))) {
        return done(authError(400, 'invalid_request'));
      }
      const required = enforce(config, 'authorize', query, new URLSearchParams(), {});
      if (!required.ok) return done(reply({ error: 'invalid_request' }, ['required'], 'invalid_request'));
      const sw = config.switches ?? {};
      if (sw.login_error) return done(reply({ error: sw.login_error }, ['login_error'], sw.login_error));
      if (sw.wrong_state) return done(reply({ code: random() }, ['wrong_state']));
      return done(redirected(target + (required.queryChanged ? '?' + query.toString() : url.search),
        required.queryChanged ? ['required'] : []));
    }
    if (url.pathname === '/oauth/userinfo') {
      if (req.method !== 'GET' && req.method !== 'POST') return done(authError(405, 'method_not_allowed'));
      let rawBody;
      try { if (req.method === 'POST') rawBody = await readBytes(req, 64 * 1024); }
      catch { return done(authError(413, 'invalid_request')); }
      const form = new URLSearchParams(rawBody?.toString());
      details.bodyNames = names(form);
      const raw = req.headers.authorization ? /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization)?.[1]
        : form.get('access_token');
      const token = await resolveToken(raw);
      if (raw && !token) return done(authError(401, 'invalid_token'));
      if (token) {
        try { client = (await accessClaims(token)).azp; } catch {}
      }
      const mode = validClient(client) ? (await settings(client)).switches?.userinfo_error : null;
      if (mode) return done(authError(Number(mode), mode === '401' ? 'invalid_token' : 'server_error', ['userinfo_error']));
      const headers = {};
      if (req.headers.authorization) headers.authorization = token && token !== raw ? 'Bearer ' + token : req.headers.authorization;
      if (typeof req.headers['content-type'] === 'string') headers['content-type'] = req.headers['content-type'];
      if (!req.headers.authorization && token && token !== raw) {
        form.set('access_token', token);
        rawBody = form.toString();
      }
      return done(await upstream(endpoint('userinfo') + url.search, { method: req.method, headers, body: rawBody }));
    }
    if (req.method !== 'POST') return done(authError(405, 'method_not_allowed'));
    if ((req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
      return done(authError(400, 'invalid_request'));
    }
    let raw;
    try { raw = await readBytes(req, 64 * 1024); } catch { return done(authError(413, 'invalid_request')); }
    const form = new URLSearchParams(raw.toString());
    const grant = form.get('grant_type');
    const auth = clientAuth(req.headers.authorization, form);
    client = auth.client;
    details = metadata(req, url, { grantType: ['authorization_code', 'refresh_token'].includes(grant) ? grant : null,
      auth: auth.auth, pkce: form.has('code_verifier'), bodyNames: names(form) });
    if (url.pathname === '/oauth/refresh' && grant !== 'refresh_token') return done(authError(400, 'unsupported_grant_type'));
    const config = validClient(client) ? await settings(client) : {};
    const query = new URLSearchParams(url.search);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name, value]) => typeof value === 'string'
      && !['host', 'connection', 'content-length', 'transfer-encoding', 'cookie', 'proxy-authorization',
        'expect', 'upgrade', 'trailer', 'te', 'keep-alive', 'accept-encoding', 'forwarded', 'x-real-ip'].includes(name)
      && !name.startsWith('x-forwarded-')
      && !(req.headers.connection ?? '').toLowerCase().split(',').some(value => value.trim() === name)));
    const requirements = enforce(config, grant, query, form, headers);
    if (!requirements.ok) return done(authError(400, 'invalid_request', ['required']));
    const sw = config.switches ?? {};
    const applied = (requirements.formChanged || requirements.queryChanged || config.required?.some(r =>
      r.where === 'header' && r.grants.includes(grant))) ? ['required'] : [];
    const fault = (status, code, name) => authError(status, code, [...applied, name]);
    const refresh = grant === 'refresh_token', code = grant === 'authorization_code';
    if (code && sw.token_error) return done(fault(sw.token_error === 'invalid_grant' ? 400 : sw.token_error === 'invalid_client' ? 401 : 500,
      sw.token_error === '500' ? 'server_error' : sw.token_error, 'token_error'));
    if (code && sw.bad_response) {
      const appliedBad = [...applied, 'bad_response'];
      const html = { status: 200, body: Buffer.from('<!doctype html><title>Simulated response</title>'),
        headers: { 'content-type': 'text/html' }, applied: appliedBad };
      const variants = {
        html, json_list: json(200, [], appliedBad), missing_token: json(200, { token_type: 'Bearer' }, appliedBad),
        oversize_token: json(200, { access_token: 'x'.repeat(32769), token_type: 'Bearer' }, appliedBad),
        redirect: redirected(origin + '/health', appliedBad),
      };
      return done(variants[sw.bad_response]);
    }
    if (refresh && sw.refresh_dead) return done(fault(400, 'invalid_grant', 'refresh_dead'));
    if (refresh && sw.refresh_custom) return done(fault(400, 'token_revoked', 'refresh_custom'));
    if (refresh && sw.refresh_error_in_200) return done(fault(200, 'bad_refresh_token', 'refresh_error_in_200'));
    if (refresh && sw.refresh_invalid_client) return done(fault(401, 'invalid_client', 'refresh_invalid_client'));
    if (refresh && sw.refresh_down && sw.refresh_down !== 'slow') return done(fault(Number(sw.refresh_down), 'server_error', 'refresh_down'));
    if ((code || refresh) && (sw.slow || (refresh && sw.refresh_down === 'slow'))) {
      applied.push(refresh && sw.refresh_down === 'slow' ? 'refresh_down' : 'slow');
      await wait(15000, signal);
      if (signal?.aborted) return done({ status: 499, body: Buffer.alloc(0), headers: {}, applied });
    }
    const forward = () => upstream(endpoint('token') + (requirements.queryChanged ? '?' + query.toString() : url.search),
      { method: 'POST', headers, body: requirements.formChanged ? form.toString() : raw });
    const oneUseToken = refresh && sw.single_use ? form.get('refresh_token') : null;
    let result;
    if (oneUseToken) {
      const digest = fingerprint(oneUseToken);
      const key = client + ':' + digest;
      while (pending.has(key)) await pending.get(key);
      const attempt = (async () => {
        if (await store.spent(client, digest)) return null;
        const value = await forward();
        // Record only successful upstream grants so invalid client authentication cannot consume a token.
        if (value.status === 200 && typeof parse(value.body)?.access_token === 'string') await store.consume(client, digest);
        return value;
      })();
      pending.set(key, attempt);
      try { result = await attempt; } finally { pending.delete(key); }
      if (!result) return done(fault(400, 'invalid_grant', 'single_use'));
      applied.push('single_use');
    } else result = await forward();
    if ((code || refresh) && result.status === 200 && (sw.no_refresh_token || sw.opaque || sw.expires_in)) {
      const data = parse(result.body);
      if (data && !Array.isArray(data) && typeof data.access_token === 'string') {
        if (sw.no_refresh_token) { delete data.refresh_token; applied.push('no_refresh_token'); }
        if (sw.opaque) {
          try {
            const claims = await accessClaims(data.access_token);
            if (claims.azp !== client) throw new Error('Client mismatch');
            const handle = 'ramble_opaque_' + random();
            await store.putOpaque(handle, data.access_token, claims.exp);
            data.access_token = handle;
            applied.push('opaque');
          } catch { return done(fault(502, 'upstream_unavailable', 'opaque')); }
        }
        if (sw.expires_in) {
          if (sw.expires_in === 'omit') delete data.expires_in;
          if (data.expires_in !== undefined && sw.expires_in === 'number') data.expires_in = Number(data.expires_in);
          if (data.expires_in !== undefined && sw.expires_in === 'string') data.expires_in = String(data.expires_in);
          applied.push('expires_in');
        }
        result = { ...result, body: Buffer.from(JSON.stringify(data)) };
      }
    }
    return done({ ...result, applied });
  }

  async function apiFault(client, claims, isLookup, signal) {
    const cfg = validClient(client) ? await settings(client) : {};
    const sw = cfg.switches ?? {};
    const applied = sw.api_cacheable ? ['api_cacheable'] : [];
    if (sw.api_slow) { applied.push('api_slow'); await wait(5000, signal); }
    const failed = (status, code, key) => ({ status, code, applied: [...applied, key] });
    if (sw.api_invalid_token) return failed(401, 'invalid_token', 'api_invalid_token');
    if (cfg.expireBefore && claims.iat <= cfg.expireBefore) return failed(401, 'invalid_token', 'expire_now');
    if (sw.api_not_eligible) return failed(403, 'not_a_member', 'api_not_eligible');
    if (sw.api_scope) return failed(403, 'insufficient_scope', 'api_scope');
    if (isLookup && sw.lookup_error) return failed(500, 'server_error', 'lookup_error');
    return { applied, ...(sw.api_response ? { response: sw.api_response } : {}) };
  }

  return { registry, settings, store, proxy, apiFault, metadata, log, resolveToken, authorizeAdmin, validClient,
    callbacks, validateCallbacks, callbackOrigins, testCallback, flushLogs: () => logTail,
    expire: client => store.expire(client, Math.floor(clock() / 1000)), shared };
}
