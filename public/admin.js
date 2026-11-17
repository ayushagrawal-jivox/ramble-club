const $ = id => document.getElementById(id);
const node = (tag, label, className) => {
  const result = document.createElement(tag);
  if (label) result.textContent = label;
  if (className) result.className = className;
  return result;
};
let page = 1, query = '', loading = false;

async function api(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.errors?.[0]?.error_message ?? 'The request could not be completed.');
  }
  return response.json();
}

function accountRow(account, tiers) {
  const name = account.name || account.email || 'Shopper';
  const row = node('article', '', 'admin-account');
  const identity = node('div', '', 'admin-identity');
  const nameEl = node('strong', name);
  const meta = node('span', account.email ?? 'No email provided');
  const id = node('code', account.subject);
  identity.append(nameEl, meta, id);
  const form = node('form', '', 'admin-edit');
  const select = node('select');
  select.setAttribute('aria-label', 'Membership tier for ' + name);
  for (const [tier, discount] of Object.entries(tiers)) {
    const option = node('option', tier + ' · ' + discount + '%');
    option.value = tier;
    select.append(option);
  }
  select.value = account.tier;
  let savedTier = account.tier;
  const save = node('button', 'Save tier', 'button small');
  save.type = 'submit';
  save.disabled = true;
  const message = node('span', '', 'row-status');
  message.setAttribute('role', 'status');
  select.addEventListener('change', () => { save.disabled = select.value === savedTier; message.textContent = ''; });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    const tier = select.value;
    select.disabled = save.disabled = true;
    message.textContent = 'Saving…';
    try {
      const result = await api('/api/admin/membership', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject: account.subject, tier }),
      });
      savedTier = result.account.tier;
      message.textContent = 'Saved as ' + savedTier + '.';
    } catch (error) {
      message.textContent = error.message;
    } finally {
      select.disabled = false;
      save.disabled = select.value === savedTier;
    }
  });
  form.append(select, save, message);
  row.append(identity, form);
  return row;
}

async function load(nextPage) {
  if (loading) return;
  loading = true;
  $('accounts').setAttribute('aria-busy', 'true');
  $('accounts').replaceChildren();
  $('pager').hidden = true;
  $('admin-status').textContent = 'Loading shoppers…';
  try {
    const data = await api('/api/admin/accounts?' + new URLSearchParams({ q: query, page: nextPage }));
    page = nextPage;
    $('tier-guide').replaceChildren(...Object.entries(data.tiers).map(([tier, discount]) =>
      node('li', tier + ' · ' + discount + '%')));
    $('accounts').replaceChildren(...data.accounts.map(account => accountRow(account, data.tiers)));
    $('admin-status').textContent = data.accounts.length ? ''
      : query ? 'No accounts match that search.' : 'Accounts appear after the shopper first signs in.';
    $('pager').hidden = !data.hasMore && page === 1;
    $('prev').disabled = page === 1;
    $('next').disabled = !data.hasMore;
    $('page-number').textContent = 'Page ' + page;
  } catch (error) {
    $('admin-status').textContent = error.message;
  } finally {
    loading = false;
    $('accounts').setAttribute('aria-busy', 'false');
  }
}
$('search-form').addEventListener('submit', event => {
  event.preventDefault();
  query = $('search').value.trim();
  load(1);
});
$('prev').addEventListener('click', () => load(page - 1));
$('next').addEventListener('click', () => load(page + 1));
load(1);
