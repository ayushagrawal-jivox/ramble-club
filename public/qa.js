const $ = id => document.getElementById(id);
const el = (tag, text) => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
};
let password = '', shared, switches, busy = false;
const client = () => $('client').value;
const url = route => '/api/qa/' + route + '?' + new URLSearchParams({ client: client() });

async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method, headers: { authorization: 'Bearer ' + password,
      ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.errors?.[0]?.error_message ?? 'The request failed.');
  return result;
}

function paintConfig(config) {
  const values = config.switches ?? {};
  $('switch-deadline').textContent = config.expiresAt ? (config.expired ? 'Switches expired at ' : 'Switches expire at ') + new Date(config.expiresAt).toLocaleString() : 'No automatic expiry on this saved configuration.';
  $('switch-grid').replaceChildren(...Object.entries(switches).map(([key, variants]) => {
    const row = el('label', key.replaceAll('_', ' '));
    const select = el('select');
    select.name = key;
    const off = el('option', 'Off');
    off.value = '';
    select.append(off);
    for (const variant of variants) {
      const option = el('option', variant === true ? 'On' : variant.replaceAll('_', ' '));
      option.value = String(variant);
      select.append(option);
    }
    select.value = values[key] === undefined ? '' : String(values[key]);
    row.append(select);
    return row;
  }));
  $('required').value = JSON.stringify(config.required ?? [], null, 2);
  $('expiry').textContent = config.expireBefore
    ? 'Rejecting access tokens issued at or before ' + new Date(config.expireBefore * 1000).toLocaleString() + '.' : '';
}

async function log() {
  const { entries } = await api(url('log'));
  $('log').replaceChildren(...entries.map(entry => {
    const row = el('details');
    row.append(el('summary', [new Date(entry.time).toLocaleTimeString(), entry.status, entry.endpoint,
      entry.grantType, entry.error, ...entry.applied].filter(Boolean).join(' · ')),
    el('pre', JSON.stringify(entry, null, 2)));
    return row;
  }));
  if (!entries.length) $('log').append(el('p', 'No requests recorded for this client.'));
}

async function refresh() {
  $('settings').hidden = client() === shared;
  if (client() !== shared) {
    paintConfig(await api(url('config')));
    const callbacks = await api(url('callbacks'));
    $('callback-urls').value = callbacks.urls.join('\n');
    $('callback-origins').textContent = 'Approved broker origins: ' + callbacks.approvedOrigins.join(', ');
    $('callback-status').textContent = '';
  }
  await log();
}
async function run(action, success = '') {
  if (busy) return;
  busy = true;
  $('console').inert = true;
  $('unlock').inert = true;
  $('qa-status').textContent = '';
  try {
    await action();
    $('qa-status').textContent = success;
  } catch (error) { $('qa-status').textContent = error.message; }
  finally {
    $('console').inert = false;
    $('unlock').inert = false;
    busy = false;
  }
}
$('unlock').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    password = $('password').value;
    $('password').value = '';
    const result = await api('/api/qa/clients');
    switches = result.switchOptions;
    shared = result.sharedLog;
    $('client').replaceChildren(...[...result.clients, shared].map(id => {
      const option = el('option', id === shared ? 'Shared / unattributed requests' : id);
      option.value = id;
      return option;
    }));
    await refresh();
    $('unlock').hidden = true;
    $('console').hidden = false;
  });
});
$('lock').addEventListener('click', () => {
  password = '';
  $('log').replaceChildren();
  $('switch-grid').replaceChildren();
  $('required').value = '';
  $('console').hidden = true;
  $('unlock').hidden = false;
  $('qa-status').textContent = '';
  $('password').focus();
});
$('client').addEventListener('change', () => run(refresh));
$('switches').addEventListener('submit', event => {
  event.preventDefault();
  const config = Object.fromEntries([...new FormData(event.currentTarget)].filter(([, value]) => value)
    .map(([key, value]) => [key, value === 'true' ? true : value]));
  run(async () => {
    let required;
    try { required = JSON.parse($('required').value || '[]'); }
    catch { throw new Error('Required parameters must be valid JSON.'); }
    paintConfig(await api(url('config'), 'PUT', { switches: config, required, durationMinutes: Number($('duration').value) }));
  }, 'Switches saved.');
});
$('reset').addEventListener('click', () => run(async () => paintConfig(await api(url('config'), 'DELETE')), 'Switches reset.'));
$('expire').addEventListener('click', () => run(async () => paintConfig(await api(url('expire'), 'POST')), 'Current tokens marked expired.'));
$('reload-log').addEventListener('click', () => run(log));
$('clear-log').addEventListener('click', () => run(async () => { await api(url('log'), 'DELETE'); await log(); }, 'Request log cleared.'));
window.addEventListener('pagehide', () => { password = ''; });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

$('callbacks').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    const urls = $('callback-urls').value.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    const saved = await api(url('callbacks'), 'PUT', { urls });
    $('callback-urls').value = saved.urls.join('\n');
    $('callback-status').textContent = 'Proxy allowlist saved. Keycloak is not changed automatically: register these exact URLs there too. No Render redeploy is needed.';
  });
});
