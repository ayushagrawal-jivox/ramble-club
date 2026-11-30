import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pricesFor } from '../src/catalog.mjs';
import { pricingContract, checkPricingResponse, simulatePricingResponse } from '../src/contract-checks.mjs';
const ids = ['SKU-1001', 'SKU-1002', 'unknown'];
const response = (body = pricesFor('Gold', ids), overrides = {}) => ({ status: 200,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, text: JSON.stringify(body), durationMs: 20, ...overrides });
test('generated contract uses user credentials, actual origin, ID first and strict call rules', () => {
  const contract = pricingContract('https://shop.example.test');
  assert.equal(contract.contract_format, 'contract/1'); assert.equal(contract.credential, 'user');
  assert.equal(contract.base_url, 'https://shop.example.test'); assert.equal(contract.fields[0].column_name, 'item_id');
  assert.equal(contract.call_rules.response_must_be_no_store, true); assert.equal(contract.call_rules.timeout_ms, 3000);
  assert.equal(contract.fields.find(field => field.column_name === 'currency')?.at, '$.data[*].currency');
  assert.equal(contract.user_value_format, 'Bearer {token}');
});
test('contract checks accept Gold, Silver and mixed known/unknown IDs', () => {
  for (const tier of ['Gold', 'Silver']) assert.ok(checkPricingResponse(response(pricesFor(tier, ids)), ids, tier).every(x => x.status === 'pass'));
});
for (const mode of ['wrong_type', 'duplicate_id', 'missing_id', 'extra_id', 'empty_data', 'not_json']) {
  test('contract detects simulated response: ' + mode, () => {
    const result = simulatePricingResponse(pricesFor('Gold', ids), mode);
    const res = response(result.body, { headers: { 'content-type': result.type, 'cache-control': 'no-store' },
      text: mode === 'not_json' ? result.body : JSON.stringify(result.body) });
    assert.ok(checkPricingResponse(res, ids, 'Gold').some(x => x.status === 'fail'));
  });
}
test('contract rejects missing cache policy, excessive latency, wrong prices and item_id in errors', () => {
  const body = pricesFor('Gold', ids); body.data[0].member_price = 99; body.errors[0].item_id = body.errors[0].error_id; delete body.errors[0].error_id;
  const result = checkPricingResponse(response(body, { headers: {}, durationMs: 3000 }), ids, 'Gold');
  for (const name of ['No-store', 'Within contract timeout', 'IDs match exactly once', 'Membership discount']) assert.equal(result.find(x => x.name === name).status, 'fail');
});

test('each price requires the catalog currency', () => {
  for (const currency of [undefined, 'EUR', 840]) {
    const body = pricesFor('Gold', ids);
    body.data[1].currency = currency;
    assert.equal(checkPricingResponse(response(body), ids, 'Gold').find(x => x.name === 'Currency').status, 'fail');
  }
});
