import { createLoginTester } from './qa-login.mjs';
import { pricingContract, simulatePricingResponse } from './contract-checks.mjs';
import { readFileSync } from 'node:fs';
import { makeOidc, memberScope, random, same } from './oidc.mjs';
import { openStore } from './store.mjs';
import { createQa, validateSettings, switchOptions } from './qa.mjs';
import { catalog, feed, pricesFor, shoppers, tiers } from './catalog.mjs';
import { artSvg } from '../public/art.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/shop.js', ['shop.js', 'text/javascript; charset=utf-8']],
  ['/art.js', ['art.js', 'text/javascript; charset=utf-8']],
  ['/admin.js', ['admin.js', 'text/javascript; charset=utf-8']],
  ['/qa-login.js', ['qa-login.js', 'text/javascript; charset=utf-8']],
  ['/qa-result.js', ['qa-result.js', 'text/javascript; charset=utf-8']],
  ['/qa.js', ['qa.js', 'text/javascript; charset=utf-8']],
  ['/images/ramble-club-logo.svg', ['ramble-club-logo.svg', 'image/svg+xml']],
].map(([route, [file, type]]) => [route, { body: readFileSync(new URL('../public/' + file, import.meta.url)), type }]));
const loginTestPage = readFileSync(new URL('../public/qa-login.html', import.meta.url));
const qaPage = readFileSync(new URL('../public/qa.html', import.meta.url));
const proxyRoutes = new Set(['/oauth/authorize', '/oauth/token', '/oauth/refresh', '/oauth/userinfo', '/.well-known/openid-configuration']);
const adminPage = readFileSync(new URL('../public/admin.html', import.meta.url));
const safeId = /^[A-Za-z0-9_-]{43}$/;
const sku = /^[A-Za-z0-9_-]{1,64}$/;
const refreshSoon = 10;
const text = value => typeof value === 'string' ? value.trim().slice(0, 254) : '';
const hasMemberScope = claims => typeof claims?.scope === 'string' && claims.scope.split(' ').includes(memberScope);

export function createApp({ origin, issuer, backchannelIssuer, clientId = 'ramble-storefront',
  clientSecret, audience = 'ramble-pricing', database = './data/store.sqlite', storage, adminSubjects = [], registrationEnabled = false, qaPassword, qaClients, qaHooks = {} }) {
  const callback = origin + '/auth/callback';
  const identityOrigin = new URL(issuer).origin;
  const oidc = makeOidc({ issuer, backchannelIssuer, clientId, clientSecret, audience, callback });
  if (qaPassword && (typeof qaPassword !== 'string' || qaPassword.length < 24 || !/^[\x21-\x7e]+$/.test(qaPassword))) {
    throw new Error('ADMIN_PASSWORD must contain at least 24 printable characters with no spaces.');
  }
  const store = storage ?? openStore(database, issuer, Boolean(qaPassword));
  const qa = qaPassword ? createQa({ origin, issuer, backchannelIssuer, clients: qaClients,
    store: store.qa, accessClaims: oidc.accessClaims, password: qaPassword, ...qaHooks }) : null;
  const tester = qa ? createLoginTester({ origin, issuer, backchannelIssuer, qa, accessClaims: oidc.accessClaims }) : null;
  const home = assets.get('/').body.toString().replace('<!-- registration-link -->', registrationEnabled
    ? '<a class="join" href="/auth/register">Create account</a>' : '');
  const admins = new Set(adminSubjects);

  async function currentShopper(claims) {
    const demo = shoppers.get(claims.sub);
    const fullName = [text(claims.given_name), text(claims.family_name)].filter(Boolean).join(' ');
    const account = await store.recordAccount(claims.sub, fullName, text(claims.email) || null, demo?.tier ?? 'Standard');
    return { name: account.name || demo?.name || account.email || 'Shopper', email: account.email,
      tier: account.tier === 'Standard' ? null : account.tier };
  }
  const inflight = new Map();
  const secure = origin.startsWith('https:');
  const cookieName = kind => (secure ? '__Host-' : '') + 'ramble_' + kind;
  const cookie = (kind, value = '', seconds = 0) => cookieName(kind) + '=' + value
    + '; Path=/; Max-Age=' + seconds + '; HttpOnly; SameSite=Lax' + (secure ? '; Secure' : '');

  function getCookie(req, kind) {
    const name = cookieName(kind) + '=';
    const found = (req.headers.cookie ?? '').split(';').map(x => x.trim()).filter(x => x.startsWith(name));
    const value = found[0]?.slice(name.length);
    return found.length === 1 && safeId.test(value ?? '') ? value : null;
  }

  async function shopperSession(id) {
    if (!id) return null;
    if (!inflight.has(id)) {
      const renewal = (async () => {
        const row = await store.get(id);
        if (!row) return null;
        const now = Math.floor(Date.now() / 1000);
        if (row.access_exp - now > refreshSoon || (!row.refresh_token && row.access_exp > now)) return row;
        if (!row.refresh_token) { await store.drop(id); return null; }
        try {
          const result = await oidc.refresh(row.refresh_token);
          if (result.access.sub !== row.subject) throw new Error('Refresh subject changed.');
          await store.update(id, row, result);
        } catch (error) {
          if (error.expired) await store.drop(id);
          else if (row.access_exp <= Math.floor(Date.now() / 1000)) throw error;
        }
        return store.get(id);
      })().finally(() => inflight.delete(id));
      inflight.set(id, renewal);
    }
    return inflight.get(id);
  }

  async function browserClaims(req) {
    const session = await shopperSession(getCookie(req, 'session'));
    if (!session) return null;
    const claims = await oidc.accessClaims(session.access_token);
    return claims.sub === session.subject && claims.azp === clientId ? claims : null;
  }

  async function jsonBody(req) {
    if ((req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') return null;
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes <= 16384) chunks.push(chunk);
      else return null;
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return null; }
  }

  async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' " + identityOrigin);
    res.setHeader('X-Frame-Options', 'DENY');
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type });
      res.end(req.method === 'HEAD' ? undefined : type.startsWith('application/json') ? JSON.stringify(body) : body);
    };
    const error = (status, code, message) => {
      if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
      return send(status, { status: 'failure', error: code, errors: [{ error_code: code, error_message: message }] });
    };
    const redirect = (location, cookies = []) => {
      if (cookies.length) res.setHeader('Set-Cookie', cookies);
      res.writeHead(303, { Location: location }).end();
    };
    const method = req.method;
    const connection = new AbortController();
    res.once?.('close', () => connection.abort());
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) return error(400, 'invalid_request', 'Invalid request path.');
      const url = new URL(req.url, origin);
      const route = url.pathname;
      if ((method === 'GET' || method === 'HEAD') && assets.has(route)) {
        const { body, type } = assets.get(route);
        if (route === '/qa.js' && !qa) return error(404, 'not_found', 'This page does not exist.');
        // The shop's sign-out forms need the browser to send the same-origin Origin header.
        if (route === '/') res.setHeader('Referrer-Policy', 'same-origin');
        return send(200, route === '/' ? home : body, type);
      }
      if (method === 'GET' && route === '/health') return send(200, { status: 'ok' });
      if (qa && proxyRoutes.has(route)) {
        const result = await qa.proxy(req, url, connection.signal);
        if (res.destroyed) return;
        res.writeHead(result.status, result.headers);
        return res.end(result.body);
      }
      if (qa && route === '/qa/login' && method === 'GET') return send(200, loginTestPage, 'text/html; charset=utf-8');
      if (tester && method === 'GET' && route === '/qa/oauth/callback') {
        const result = await tester.callbackResult(url, getCookie(req, 'qa'));
        const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
        return send(200, '<!doctype html><html lang="en"><meta charset="utf-8"><title>Login test result</title>'
          + '<link rel="stylesheet" href="/style.css"><script defer src="/qa-result.js"></script>'
          + '<body class="frame admin" data-run="' + escape(result.id) + '" data-error="' + escape(result.error) + '">'
          + '<h1>Login test</h1><p id="result">Returning to the test page…</p><a href="/qa/login">Open login tester</a></body></html>', 'text/html; charset=utf-8');
      }
      if (tester && method === 'GET' && route === '/qa/oauth/logout') {
        try { return redirect(await tester.logout(url, getCookie(req, 'qa'))); }
        catch { return error(400, 'invalid_request', 'Logout link expired or belongs to another browser.'); }
      }
      if (qa && route === '/qa' && method === 'GET') return send(200, qaPage, 'text/html; charset=utf-8');
      if (qa && route.startsWith('/api/qa/')) {
        if (!qa.authorizeAdmin(req.headers.authorization)) {
          return error(401, 'invalid_token', 'Enter the QA admin password.');
        }
        if (method === 'GET' && route === '/api/qa/clients') {
          return send(200, { clients: [...qa.registry.keys()], sharedLog: qa.shared, switchOptions });
        }
        if (route === '/api/qa/contract' && method === 'GET') return send(200, pricingContract(origin));
        if (route.startsWith('/api/qa/login/')) {
          try {
            if (route === '/api/qa/login/start' && method === 'POST') {
              const browser = getCookie(req, 'qa') ?? random();
              const result = await tester.start(await jsonBody(req), browser);
              res.setHeader('Set-Cookie', cookie('qa', browser, 3600));
              return send(200, result);
            }
            if (route === '/api/qa/login/run' && method === 'GET') return send(200, await tester.get(url.searchParams.get('id'), getCookie(req, 'qa')));
            const action = route.slice('/api/qa/login/'.length);
            if (method === 'POST' && ['checks', 'refresh', 'logout', 'clear'].includes(action)) {
              return send(200, await tester.action((await jsonBody(req))?.id, getCookie(req, 'qa'), action));
            }
            return error(405, 'method_not_allowed', 'Unsupported test action.');
          } catch (problem) { return error(400, 'invalid_request', problem.safe ? problem.message : 'Invalid test settings or test state unavailable.'); }
        }
        const client = url.searchParams.get('client');
        const logOnly = route === '/api/qa/log';
        if (!qa.validClient(client) && !(logOnly && client === qa.shared)) {
          return error(400, 'invalid_request', 'Select a configured QA client.');
        }
        if (method === 'GET' && logOnly) {
          await qa.flushLogs();
          return send(200, { entries: await qa.store.list(client) });
        }
        if (route === '/api/qa/callbacks') {
          if (method === 'PUT') {
            let urls;
            try { urls = qa.validateCallbacks((await jsonBody(req))?.urls); }
            catch (problem) { return error(400, 'invalid_request', problem.message); }
            await qa.store.saveCallbacks(client, urls);
          } else if (method !== 'GET') return error(405, 'method_not_allowed', 'Use GET or PUT.');
          return send(200, { urls: await qa.callbacks(client), approvedOrigins: qa.callbackOrigins,
            testCallback: qa.testCallback, keycloakSync: 'manual' });
        }
        if (method === 'GET' && route === '/api/qa/config') return send(200, await qa.settings(client));
        if (method === 'PUT' && route === '/api/qa/config') {
          let config;
          try { config = validateSettings(await jsonBody(req)); }
          catch (problem) { return error(400, 'invalid_request', problem.message); }
          await qa.store.save(client, config);
          return send(200, await qa.settings(client));
        }
        if (method === 'DELETE' && logOnly) {
          await qa.flushLogs();
          await qa.store.clear(client);
          return send(200, { ok: true });
        }
        if (method === 'DELETE' && route === '/api/qa/config') {
          await qa.store.reset(client);
          return send(200, await qa.settings(client));
        }
        if (method === 'POST' && route === '/api/qa/expire') {
          await qa.expire(client);
          return send(200, await qa.settings(client));
        }
        return error(405, 'method_not_allowed', 'This action is not supported.');
      }

      if (method === 'GET' && (route === '/auth/login' || (registrationEnabled && route === '/auth/register'))) {
        await store.take(getCookie(req, 'login'));
        const id = random(), login = { state: random(), nonce: random(), verifier: random(),
          returnTo: route === '/auth/login' && url.searchParams.get('next') === 'admin' ? '/admin' : '/' };
        await store.start(id, login);
        return redirect(oidc.authorization(login, route === '/auth/register'), [cookie('login', id, 600)]);
      }
      if (method === 'GET' && route === '/auth/callback') {
        const login = await store.take(getCookie(req, 'login'));
        const clear = cookie('login');
        if (!login || !same(url.searchParams.get('state'), login.state)
            || (url.searchParams.has('iss') && url.searchParams.get('iss') !== issuer)) {
          return redirect('/?login=invalid', [clear]);
        }
        if (url.searchParams.get('error') === 'access_denied') return redirect('/?login=cancelled', [clear]);
        const code = url.searchParams.get('code');
        if (!code || code.length > 4096) return redirect('/?login=failed', [clear]);
        let result;
        try { result = await oidc.exchange(code, login); }
        catch { return redirect('/?login=failed', [clear]); }
        await store.drop(getCookie(req, 'session'));
        const id = random();
        await currentShopper(result.access);
        await store.save(id, result);
        return redirect(login.return_to === '/admin' ? '/admin' : '/', [clear, cookie('session', id, 8 * 3600)]);
      }
      if (method === 'POST' && (route === '/auth/logout' || route === '/auth/switch')) {
        if (req.headers.origin !== origin) return error(403, 'invalid_origin', 'Use the storefront to sign out.');
        const id = getCookie(req, 'session');
        const session = await store.get(id);
        await store.drop(id);
        const next = route === '/auth/switch' ? '/auth/login' : '/';
        return redirect(session?.id_token ? oidc.logout(session.id_token, origin + next) : next, [cookie('session')]);
      }
      if (route === '/admin' || route === '/api/admin/accounts' || route === '/api/admin/membership') {
        if (admins.size === 0) return error(404, 'not_found', 'Membership administration is not configured.');
        const claims = await browserClaims(req);
        if (!claims) {
          if (route === '/admin' && method === 'GET') return redirect('/auth/login?next=admin');
          return error(401, 'invalid_token', 'Sign in as a membership administrator.');
        }
        if (!admins.has(claims.sub)) return error(403, 'forbidden', 'This account cannot manage memberships.');
        if (route === '/admin' && method === 'GET') return send(200, adminPage, 'text/html; charset=utf-8');
        if (route === '/api/admin/accounts' && method === 'GET') {
          const query = (url.searchParams.get('q') ?? '').slice(0, 254).toLowerCase().trim();
          const page = Number(url.searchParams.get('page') ?? 1);
          if (!Number.isSafeInteger(page) || page < 1 || page > 10000) {
            return error(400, 'invalid_request', 'Invalid page number.');
          }
          const rows = await store.accounts(query, (page - 1) * 50);
          return send(200, { accounts: rows.slice(0, 50), tiers, hasMore: rows.length > 50 });
        }
        if (route === '/api/admin/membership' && method === 'PATCH') {
          if (req.headers.origin !== origin) return error(403, 'invalid_origin', 'Use the Ramble Club admin page.');
          const body = await jsonBody(req);
          if (typeof body?.subject !== 'string' || !body.subject.length || body.subject.length > 255
              || typeof body.tier !== 'string' || !Object.hasOwn(tiers, body.tier)) {
            return error(400, 'invalid_request', 'Select an account and a valid tier.');
          }
          const row = await store.changeTier(body.subject, body.tier);
          if (!row) return error(404, 'not_found', 'That account has not signed in yet.');
          return send(200, { account: row });
        }
        res.setHeader('Allow', route === '/api/admin/membership' ? 'PATCH' : 'GET');
        return error(405, 'invalid_request', 'Method not allowed.');
      }
      if (method === 'GET' && route === '/api/catalog') {
        const claims = await browserClaims(req);
        const shopper = claims ? await currentShopper(claims) : null;
        return send(200, {
          items: catalog,
          shopper,
          ...(claims && admins.has(claims.sub) ? { canManageMembership: true } : {}),
          ...(shopper?.tier && hasMemberScope(claims)
            ? { memberPrices: pricesFor(shopper.tier, catalog.map(item => item.id)).data } : {}),
        });
      }
      if (method === 'GET' && route === '/feed.csv') {
        res.setHeader('Content-Disposition', 'attachment; filename="ramble-club-products.csv"');
        return send(200, feed(origin), 'text/csv; charset=utf-8');
      }
      const image = /^\/images\/([^/]+)\.svg$/.exec(route);
      if ((method === 'GET' || method === 'HEAD') && image) {
        const item = catalog.find(entry => entry.id === image[1]);
        return item ? send(200, artSvg(item), 'image/svg+xml') : error(404, 'not_found', 'This image does not exist.');
      }
      const loyaltyRoute = /^\/api\/v1\/customers\/([^/]+)\/loyalty$/.exec(route);
      const isProfile = route === '/api/v1/me';
      const isLarge = route === '/api/v1/me/large';
      const isLookup = isProfile || isLarge || !!loyaltyRoute;
      if (route === '/api/v1/realtime/member-prices' || isLookup) {
        const details = qa?.metadata(req, url, { endpoint: loyaltyRoute ? '/api/v1/customers/{customerId}/loyalty' : route });
        let client, applied = [], responseMode;
        const track = (status, code) => { void qa?.log(client, details, status, code, applied); };
        const bad = async (status, code, message) => { await track(status, code); return error(status, code, message); };
        const respond = async body => {
          const result = !isLookup && responseMode ? simulatePricingResponse(body, responseMode) : { body, type: 'application/json; charset=utf-8' };
          if (!isLookup && responseMode) applied.push('api_response:' + responseMode);
          track(200, null);
          return send(200, result.body, result.type);
        };
        if (method !== 'GET' && (isLookup || method !== 'POST')) {
          res.setHeader('Allow', isLookup ? 'GET' : 'GET, POST');
          return await bad(405, 'method_not_allowed', isLookup ? 'Use GET.' : 'Use GET or POST.');
        }
        const { authorization, 'x-brand-token': brandToken } = req.headers;
        const raw = authorization ? /^Bearer ([^\s,]+)$/i.exec(authorization)?.[1] : brandToken;
        const token = qa ? await qa.resolveToken(raw) : raw;
        let claims;
        try { claims = await oidc.accessClaims(token); }
        catch (problem) {
          if (problem.code === 'ERR_JWKS_TIMEOUT' || (problem instanceof TypeError && problem.message === 'fetch failed')) {
            return await bad(503, 'temporarily_unavailable', 'Token verification is temporarily unavailable.');
          }
          return await bad(401, 'invalid_token', 'Use a valid Ramble Club access token.');
        }
        client = claims.azp;
        if (qa) {
          const fault = await qa.apiFault(client, claims, isLookup, connection.signal);
          applied = fault.applied;
          responseMode = fault.response;
          if (connection.signal.aborted) return await track(499, null);
          if (applied.includes('api_cacheable')) res.removeHeader?.('Cache-Control');
          if (fault.status) return await bad(fault.status, fault.code, 'Simulated brand API response.');
        }
        if (!hasMemberScope(claims)) return await bad(403, 'insufficient_scope', 'The token needs the loyalty.read scope.');
        if (loyaltyRoute) {
          let id;
          try { id = decodeURIComponent(loyaltyRoute[1]); } catch {}
          if (id !== claims.sub) return await bad(403, 'not_a_member', 'This customer does not belong to the signed-in shopper.');
        }
        const shopper = await currentShopper(claims);
        if (isProfile || isLarge) {
          const customer = { id: claims.sub, ...shopper };
          return await respond(isLarge ? { customer, payload: 'x'.repeat(20 * 1024) } : { customer });
        }
        if (loyaltyRoute) return await respond({ points: shoppers.get(claims.sub)?.points ?? 0,
          tier: shopper.tier?.toLowerCase() ?? 'standard' });
        const body = method === 'POST' ? await jsonBody(req) : null;
        if (details && body && typeof body === 'object' && !Array.isArray(body)) details.bodyNames = Object.keys(body).sort().slice(0, 100);
        const ids = method === 'GET' ? url.searchParams.get('item_ids')?.split(',').map(id => id.trim()) : body?.items;
        const tokens = Array.isArray(ids) && method === 'POST' ? ids.map(item => item?.item_id) : ids;
        if (!Array.isArray(tokens) || tokens.length === 0 || tokens.length > 100
            || tokens.some(id => typeof id !== 'string' || !sku.test(id))) {
          return await bad(400, 'invalid_request', 'Send 1 to 100 valid item IDs.');
        }
        // Standard shoppers get retail (0% off), so a brand agent always has a price to show.
        return await respond(pricesFor(shopper.tier ?? 'Standard', tokens));
      }
      return error(404, 'not_found', 'This page does not exist.');
    } catch {
      if (!res.destroyed) return error(503, 'temporarily_unavailable', 'Ramble Club is temporarily unavailable.');
    }
  }
  return { handler, close: async () => { await qa?.flushLogs(); await store.close(); } };
}
