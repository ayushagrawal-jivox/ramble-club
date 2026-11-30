import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore, openPostgresStore } from '../src/store.mjs';

test('callback lists and browser-bound pending test runs persist across restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ramble-qa-store-'));
  const path = join(directory, 'store.sqlite');
  const issuer = 'https://auth.example/realms/test';
  let store = openStore(path, issuer, true);
  try {
    const first = ['https://broker.example/oauth/callback/one'];
    const saved = [...first, 'https://broker.example/oauth/callback/two'];
    assert.deepEqual(await store.qa.callbacks('client', first), first);
    await store.qa.saveCallbacks('client', saved);
    await store.qa.createRun('id', 'browser', 'state', { phase: 'awaiting-login', privateFixture: 'secret' });
    await store.close(); store = openStore(path, issuer, true);
    assert.deepEqual(await store.qa.callbacks('client', first), saved);
    await store.qa.reset('client');
    assert.deepEqual(await store.qa.callbacks('client', []), saved);
    assert.equal(await store.qa.run('id', 'other-browser'), null);
    assert.equal(await store.qa.takeRun('state', 'other-browser'), null);
    const consumed = await Promise.all([store.qa.takeRun('state', 'browser'), store.qa.takeRun('state', 'browser')]);
    assert.equal(consumed.filter(Boolean).length, 1);
    await store.qa.deleteRun('id'); assert.equal(await store.qa.run('id', 'browser'), null);
  } finally { await store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('Postgres callback and test-run state survives reconnect and consumes callback state atomically', {
  skip: !process.env.RAMBLE_TEST_POSTGRES_URL,
}, async () => {
  const issuer = 'https://qa-storage.example/' + crypto.randomUUID();
  const caFile = process.env.RAMBLE_TEST_POSTGRES_CA_FILE;
  const connect = () => openPostgresStore(process.env.RAMBLE_TEST_POSTGRES_URL, issuer, true,
    caFile ? readFileSync(caFile, 'utf8') : undefined);
  let store = await connect();
  const id = crypto.randomUUID(), state = crypto.randomUUID();
  const urls = ['https://broker.example/oauth/callback/first', 'https://broker.example/oauth/callback/second'];
  try {
    await store.qa.saveCallbacks('client', urls);
    await store.qa.createRun(id, 'browser', state, { phase: 'awaiting-login' });
    await store.close(); store = await connect();
    assert.deepEqual(await store.qa.callbacks('client', []), urls);
    assert.equal((await store.qa.run(id, 'browser')).phase, 'awaiting-login');
    assert.equal(await store.qa.run(id, 'other'), null);
    const consumed = await Promise.all([store.qa.takeRun(state, 'browser'), store.qa.takeRun(state, 'browser')]);
    assert.equal(consumed.filter(Boolean).length, 1);
    await store.qa.clearRun(id, 'other');
    assert.ok(await store.qa.run(id, 'browser'));
    await store.qa.clearRun(id, 'browser');
    assert.equal(await store.qa.run(id, 'browser'), null);
    await store.qa.reset('client');
    assert.deepEqual(await store.qa.callbacks('client', []), urls);
  } finally { await store.close(); }
});
