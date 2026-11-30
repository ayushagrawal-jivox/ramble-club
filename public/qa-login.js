const $ = id => document.getElementById(id);
let password = '', runId = '', busy = false, poll, popup;
const node = (tag, text) => { const el = document.createElement(tag); el.textContent = text; return el; };
async function api(path, method = 'GET', body) {
  const response = await fetch('/api/qa/' + path, { method, headers: { authorization: 'Bearer ' + password,
    ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.errors?.[0]?.error_message ?? 'Test request failed.');
  return result;
}
function paint(run) {
  runId = run.id;
  $('run').hidden = false;
  $('run-summary').textContent = `${run.client} · ${run.mode} · ${run.phase}` + (run.accessExpiresAt ? ' · access token expires ' + new Date(run.accessExpiresAt * 1000).toLocaleTimeString() : '');
  $('profile').textContent = run.profile ? JSON.stringify(run.profile, null, 2) : 'No verified customer profile yet.';
  $('steps').replaceChildren(...run.steps.map(s => node('li', `${s.status.toUpperCase()} · ${s.name} — ${s.detail}`)));
  $('contract-checks').replaceChildren(...run.contractChecks.map(s => node('li', `${s.status.toUpperCase()} · ${s.name} — ${s.detail}`)));
  $('prices').textContent = run.prices.length ? JSON.stringify(run.prices, null, 2) : '';
  $('refresh').disabled = !run.hasRefreshToken || run.phase !== 'authenticated';
  $('checks').disabled = !run.canUseToken || run.phase !== 'authenticated';
  $('logout').disabled = !run.canLogout || run.phase !== 'authenticated';
  if (!['awaiting-login', 'logging-out', 'logout-ready'].includes(run.phase)) clearInterval(poll);
}
async function reload() {
  try { if (runId) paint(await api('login/run?' + new URLSearchParams({ id: runId }))); }
  catch (error) { clearInterval(poll); throw error; }
}
async function perform(fn) {
  if (busy) return;
  busy = true; $('status').textContent = ''; $('console').inert = true;
  try { await fn(); } catch (e) { $('status').textContent = e.message; }
  finally { busy = false; $('console').inert = false; }
}
function watch() {
  clearInterval(poll);
  poll = setInterval(() => { if (!busy && password && runId) perform(reload); }, 2500);
}
$('unlock').addEventListener('submit', event => {
  event.preventDefault();
  perform(async () => {
    password = $('password').value; $('password').value = '';
    const result = await api('clients');
    $('client').replaceChildren(...result.clients.map(id => { const option = node('option', id); option.value = id; return option; }));
    $('callback').textContent = location.origin + '/qa/oauth/callback';
    $('console').hidden = false; $('unlock').hidden = true;
  });
});
$('client').addEventListener('change', () => {
  $('auth').value = $('client').value === 'brandstore-broker' ? 'basic' : 'none';
  $('secret').value = ''; $('secret').disabled = $('auth').value === 'none';
});
$('auth').addEventListener('change', () => { $('secret').disabled = $('auth').value === 'none'; if ($('secret').disabled) $('secret').value = ''; });
$('login').addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  popup = window.open('about:blank', 'ramble-login-' + Date.now(), 'width=650,height=800');
  if (!popup) { $('status').textContent = 'Allow popups for this site, then start again.'; return; }
  perform(async () => {
    try {
      if (runId) await api('login/clear', 'POST', { id: runId });
      const result = await api('login/start', 'POST', {
        client: $('client').value, mode: $('mode').value, auth: $('auth').value, secret: $('secret').value,
        provider: $('provider').value, prompt: $('prompt').value, pkce: $('pkce').checked, offline: $('offline').checked,
        separateRefresh: $('separate-refresh').checked, parameters: JSON.parse($('parameters').value || '[]'),
      });
      $('secret').value = ''; paint(result); popup.location.href = result.authorizationUrl; watch();
    } catch (e) { popup.close(); throw e; }
  });
});
for (const action of ['checks', 'refresh', 'clear']) $(action).addEventListener('click', () => perform(async () => {
  const result = await api('login/' + action, 'POST', { id: runId });
  if (action === 'clear') { clearInterval(poll); runId = ''; $('run').hidden = true; $('profile').textContent = ''; }
  else paint(result);
}));
$('reload').addEventListener('click', () => perform(reload));
$('logout').addEventListener('click', () => {
  if (busy) return;
  popup = window.open('about:blank', 'ramble-logout-' + Date.now(), 'width=650,height=800');
  if (!popup) { $('status').textContent = 'Allow popups to test logout.'; return; }
  perform(async () => { try { const result = await api('login/logout', 'POST', { id: runId }); popup.location.href = result.url; watch(); }
    catch (e) { popup.close(); throw e; } });
});
$('contract').addEventListener('click', () => perform(async () => { $('contract-json').textContent = JSON.stringify(await api('contract'), null, 2); }));
function lock() {
  clearInterval(poll); password = ''; runId = ''; $('secret').value = ''; $('parameters').value = '[]';
  $('profile').textContent = ''; $('steps').replaceChildren(); $('prices').textContent = ''; $('contract-checks').replaceChildren();
  $('console').hidden = true; $('unlock').hidden = false; $('run').hidden = true;
}
$('lock').addEventListener('click', () => perform(async () => { try { if (runId) await api('login/clear', 'POST', { id: runId }); } finally { lock(); } }));
window.addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== popup || event.data?.type !== 'ramble-login-complete') return;
  if (event.data.error) { clearInterval(poll); $('status').textContent = event.data.error; }
  else if (event.data.id === runId) perform(reload);
});
window.addEventListener('pagehide', lock);
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
