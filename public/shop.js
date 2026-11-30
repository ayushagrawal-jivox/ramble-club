window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});

const elements = Object.fromEntries(['account', 'membership', 'item-count', 'filters', 'products', 'notice', 'account-profile', 'profile-details']
  .map(id => [id, document.getElementById(id)]));
const ui = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const shapes = {
  pack: '<path d="M58 31v-8c0-9 24-9 24 0v8" fill="none" stroke="currentColor" stroke-width="5"/><path d="M39 43c0-10 11-17 29-17h5c18 0 29 8 29 17l7 61c1 11-7 18-15 18H46c-8 0-16-7-15-18z" fill="currentColor"/><path d="M42 62c12 7 45 9 57 0M50 42c7-5 33-5 40 0M46 89c13-5 35-5 49 0v18H46z" fill="none" stroke="#fff9e3" stroke-opacity=".7" stroke-width="2.5"/><path d="M66 63h9v14h-9z" fill="#e6b47b"/>',
  flask: '<path d="M53 44V28c0-5 4-9 9-9h16c5 0 9 4 9 9v16" fill="none" stroke="#4b4135" stroke-width="6"/><path d="M55 35h30l2 12 10 12v48c0 9-5 14-13 14H56c-8 0-13-5-13-14V59l10-12z" fill="currentColor"/><path d="M46 67h48m-48 33h48" stroke="#fff9e3" stroke-opacity=".65" stroke-width="2"/><path d="m56 89 10-13 8 9 5-5 7 9z" fill="#fff9e3" opacity=".76"/>',
  cap: '<path d="M32 78c0-23 14-38 40-38 23 0 36 17 37 38l-24 15-43-4z" fill="currentColor"/><path d="M68 41c-13 7-18 19-18 38m23-38c15 3 24 17 25 36" stroke="#fff9e3" stroke-opacity=".55" stroke-width="2.5" fill="none"/><path d="M31 78c25 15 54 11 77 0 21 4 30 14 24 19-13 12-82 12-102-10-3-3-3-7 1-9" fill="currentColor"/><path d="M33 82c31 18 63 17 90 10" fill="none" stroke="#fff9e3" stroke-opacity=".65" stroke-width="2.3"/>',
  lantern: '<path d="M48 49V37c0-22 44-22 44 0v12" stroke="currentColor" stroke-width="5" fill="none"/><path d="M44 48h52l-7 11v39l11 10v10H40v-10l11-10V59z" fill="currentColor"/><path d="M54 62h32v34H54z" fill="#f2ce91"/><path d="M65 93c-7-7-3-15 6-23-1 6 2 9 5 12s3 8-1 11z" fill="#fff4cd"/><path d="M47 50h46m-47 59h48" stroke="#fff9e3" stroke-opacity=".65" stroke-width="2"/>',
};

const signedOutAccount = elements.account.cloneNode(true);
const signedOutMembership = elements.membership.cloneNode(true);
function clearAccount() {
  elements.account.replaceChildren(...[...signedOutAccount.childNodes].map(n => n.cloneNode(true)));
  elements.membership.replaceChildren(...[...signedOutMembership.childNodes].map(n => n.cloneNode(true)));
  elements['profile-details'].replaceChildren();
  elements['account-profile'].querySelectorAll('a').forEach(n => n.remove());
  elements['account-profile'].hidden = true;
  memberPrices = new Map();
}

let catalog = [], memberPrices = new Map(), category = 'All gear';
function product(item) {
  const card = ui('article', '', 'product');
  const art = ui('div', '', 'product-art ' + item.color);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 140 140');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = Object.hasOwn(shapes, item.art) ? shapes[item.art] : '';
  art.append(ui('span', item.category), svg);
  const content = ui('div', '', 'product-body');
  const prices = ui('div', '', 'prices');
  const member = memberPrices.get(item.id);
  if (member) {
    prices.append(ui('span', 'Retail ' + usd.format(item.cents / 100), 'public-price'),
      ui('b', usd.format(member.member_price) + ' member', 'member-price'));
  } else {
    prices.append(ui('b', usd.format(item.cents / 100)), ui('span', item.inStock ? item.id : 'Out of stock', 'public-price'));
  }
  content.append(ui('h3', item.name), ui('p', item.description, 'product-description'), prices);
  card.append(art, content);
  return card;
}
function render() {
  const active = category === 'All gear' ? catalog : catalog.filter(item => item.category === category);
  elements['item-count'].textContent = active.length + (active.length === 1 ? ' item' : ' items');
  elements.products.replaceChildren(...active.map(product));
  for (const button of elements.filters.children) button.setAttribute('aria-pressed', String(button.textContent === category));
}
function signedIn(shopper, canManageMembership) {
  const form = ui('form');
  form.method = 'post'; form.action = '/auth/logout';
  const button = ui('button', 'Sign out', 'button small');
  button.type = 'submit';
  form.append(button);
  elements.account.replaceChildren(ui('span', 'Hi, ' + shopper.name, 'account-name'), form);
  const details = elements['profile-details'];
  if (canManageMembership) {
    const link = ui('a', 'Manage memberships', 'join');
    link.href = '/admin';
    details.after(link);
  }
  for (const [label, value] of [['Name', shopper.name], ['Email', shopper.email ?? 'Not provided'], ['Membership', shopper.tier ?? 'Standard']]) {
    const field = ui('div');
    field.append(ui('dt', label), ui('dd', value));
    details.append(field);
  }
  elements['account-profile'].hidden = false;
  const message = ui('p');
  message.append(ui('strong', shopper.tier ? shopper.tier + ' member' : 'Signed in'),
    ui('span', shopper.tier ? 'Your member prices are shown below.' : 'This account sees standard prices.'));
  const switcher = ui('form');
  switcher.method = 'post'; switcher.action = '/auth/switch';
  const switchButton = ui('button', 'Switch account ↗', 'switch');
  switchButton.type = 'submit';
  switcher.append(switchButton);
  elements.membership.replaceChildren(message, switcher);
}

const loginStatus = new URL(location.href).searchParams.get('login');
if (loginStatus) {
  const notices = new Map([
    ['cancelled', 'Sign-in was cancelled. You can keep browsing or try again.'],
    ['invalid', 'That sign-in request expired. Please try again.'],
    ['failed', 'Sign-in didn’t complete. Please try again.'],
  ]);
  if (notices.has(loginStatus)) {
    elements.notice.textContent = notices.get(loginStatus);
    elements.notice.hidden = false;
  }
  history.replaceState(null, '', location.pathname + location.hash);
}

let loadVersion = 0;
async function loadCatalog() {
  const version = ++loadVersion;
  clearAccount();
  if (catalog.length) render();
  try {
    const response = await fetch('/api/catalog');
    if (!response.ok) throw new Error('Catalog unavailable');
    const data = await response.json();
    if (version !== loadVersion) return;
    catalog = data.items;
    elements.filters.replaceChildren();
    memberPrices = new Map((data.memberPrices ?? []).map(row => [row.item_id, row]));
    if (data.shopper) signedIn(data.shopper, data.canManageMembership);
    for (const name of ['All gear', ...new Set(catalog.map(item => item.category))]) {
      const filter = ui('button', name);
      filter.type = 'button';
      filter.addEventListener('click', () => { category = name; render(); });
      elements.filters.append(filter);
    }
    render();
  } catch {
    if (version !== loadVersion) return;
    elements.products.replaceChildren(ui('p', 'The gear shelf isn’t available right now. Refresh to try again.'));
  }
}
loadCatalog();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') loadCatalog();
  else { ++loadVersion; clearAccount(); if (catalog.length) render(); }
});
window.addEventListener('focus', () => { if (document.visibilityState === 'visible') loadCatalog(); });
