import { readFileSync } from 'node:fs';
import { catalog, tiers } from './catalog.mjs';

const template = JSON.parse(readFileSync(new URL('../keycloak/agent-contract.example.json', import.meta.url)));
export function pricingContract(origin) {
  return { ...structuredClone(template), base_url: origin,
    call_rules: { ...template.call_rules, retries: 0, response_must_be_no_store: true } };
}

// Checks the actual HTTP answer, including unknown IDs. No authentication is simulated here.
export function checkPricingResponse({ status, headers, text, durationMs }, ids, tier) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, status: ok ? 'pass' : 'fail', detail });
  add('HTTP status', status === 200, `HTTP ${status}`);
  add('JSON content type', /application\/json/i.test(headers['content-type'] ?? ''), headers['content-type'] ?? 'Missing');
  add('No-store', /(?:^|,)\s*no-store\s*(?:,|$)/i.test(headers['cache-control'] ?? ''), headers['cache-control'] ?? 'Missing');
  add('Within contract timeout', durationMs < 3000, `${Math.round(durationMs)} ms (limit 3000 ms)`);
  let body;
  try { body = JSON.parse(text); } catch {}
  const envelope = body && !Array.isArray(body) && body.status === 'success'
    && typeof body.generated_at === 'string' && Number.isFinite(Date.parse(body.generated_at))
    && Array.isArray(body.data) && Array.isArray(body.errors);
  add('Response envelope', !!envelope, envelope ? 'success, generated_at, data and errors present' : 'Expected a success envelope with a valid timestamp');
  if (!envelope) return checks;
  const wanted = [...new Set(ids)];
  const returned = [...body.data.map(x => x?.item_id), ...body.errors.map(x => x?.error_id)];
  add('IDs match exactly once', returned.length === wanted.length && wanted.every(id => returned.filter(value => value === id).length === 1),
    'Every requested ID must occur once in data.item_id or errors.error_id, with no extra IDs');
  add('Field types', body.data.every(x => typeof x?.item_id === 'string' && typeof x.member_price === 'number' && Number.isFinite(x.member_price))
    && body.errors.every(x => typeof x?.error_id === 'string' && typeof x.error_code === 'string' && typeof x.error_message === 'string'),
    'Member prices must be finite numbers; errors must use error_id');
  const known = new Map(catalog.map(item => [item.id, item]));
  add('Currency', body.data.every(row => typeof row?.currency === 'string' && row.currency === known.get(row.item_id)?.currency),
    'Each member price must use the catalog currency for that product');
  const knownIds = wanted.filter(id => known.has(id));
  const unknownIds = wanted.filter(id => !known.has(id));
  add('Known and unknown products', knownIds.every(id => body.data.some(x => x?.item_id === id))
    && unknownIds.every(id => body.errors.some(x => x?.error_id === id && x.error_code === 'not_found')),
    'Known products have prices; unknown products have not_found errors');
  if (tier && Object.hasOwn(tiers, tier)) {
    add('Membership discount', body.data.every(x => known.has(x?.item_id)
      && x.member_price === Math.round(known.get(x.item_id).cents * (100 - tiers[tier]) / 100) / 100),
      `${tier}: ${tiers[tier]}% discount`);
  }
  return checks;
}

export function simulatePricingResponse(body, mode) {
  const value = structuredClone(body);
  if (mode === 'not_json') return { body: '<html>Simulated upstream error</html>', type: 'text/html; charset=utf-8' };
  if (mode === 'wrong_type') for (const item of value.data) item.member_price = 'not-a-number';
  if (mode === 'duplicate_id' && value.data.length) value.data.push({ ...value.data[0] });
  if (mode === 'missing_id') value.data.pop();
  if (mode === 'extra_id') value.data.push({ item_id: 'not-requested', member_price: 12 });
  if (mode === 'empty_data') { value.data = []; value.errors = []; }
  return { body: value, type: 'application/json; charset=utf-8' };
}
