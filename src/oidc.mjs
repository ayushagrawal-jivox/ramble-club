import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export const random = () => randomBytes(32).toString('base64url');
export const challenge = value => createHash('sha256').update(value).digest('base64url');
export const same = (a, b) => typeof a === 'string' && typeof b === 'string'
  && a.length === b.length && Buffer.byteLength(a) === Buffer.byteLength(b)
  && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const memberScope = 'loyalty.read';

export function makeOidc({ issuer, backchannelIssuer = issuer, clientId, clientSecret, audience, callback }) {
  const endpoint = (origin, name) => origin + '/protocol/openid-connect/' + name;
  const jwks = createRemoteJWKSet(new URL(endpoint(backchannelIssuer, 'certs')), { timeoutDuration: 2200 });
  const verify = (token, target) => jwtVerify(token, jwks, {
    algorithms: ['RS256'], issuer, audience: target, requiredClaims: ['sub', 'exp', 'iat'],
  });

  async function tokens(fields) {
    const body = new URLSearchParams({ ...fields, client_id: clientId });
    if (clientSecret) body.set('client_secret', clientSecret);
    const response = await fetch(endpoint(backchannelIssuer, 'token'), {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({}));
      const error = new Error('The identity provider declined the token request.');
      error.expired = response.status === 400 && failure.error === 'invalid_grant';
      throw error;
    }
    const result = await response.json();
    if (typeof result.access_token !== 'string' || result.access_token.length > 32768
        || result.token_type?.toLowerCase() !== 'bearer'
        || (result.refresh_token !== undefined
          && (typeof result.refresh_token !== 'string' || result.refresh_token.length > 32768))) {
      throw new Error('Unexpected token response.');
    }
    const access = await accessClaims(result.access_token);
    if (access.azp !== clientId) throw new Error('Unexpected token client.');
    return { ...result, access };
  }

  async function accessClaims(token) {
    if (!token || token.length > 32768) throw new Error('Missing or invalid token.');
    const { payload } = await verify(token, audience);
    if (payload.typ !== 'Bearer' || typeof payload.sub !== 'string') throw new Error('Expected an access token.');
    return payload;
  }

  return {
    authorization({ state, nonce, verifier }, register = false) {
      const url = new URL(endpoint(issuer, register ? 'registrations' : 'auth'));
      url.search = new URLSearchParams({
        client_id: clientId, response_type: 'code', redirect_uri: callback,
        scope: 'openid profile email ' + memberScope, state, nonce, code_challenge: challenge(verifier),
        code_challenge_method: 'S256', prompt: 'login',
      });
      return url.href;
    },
    async exchange(code, login) {
      const result = await tokens({
        grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: login.verifier,
      });
      const { payload: id } = await verify(result.id_token, clientId);
      if (!same(id.nonce, login.nonce) || id.sub !== result.access.sub
          || (id.azp !== undefined && id.azp !== clientId)
          || (Array.isArray(id.aud) && id.aud.length > 1 && id.azp !== clientId)) {
        throw new Error('The login did not match the original request.');
      }
      return result;
    },
    logout(idToken, returnTo) {
      const url = new URL(endpoint(issuer, 'logout'));
      url.search = new URLSearchParams({ client_id: clientId, id_token_hint: idToken,
        post_logout_redirect_uri: returnTo });
      return url.href;
    },
    refresh: refreshToken => tokens({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    accessClaims,
  };
}
