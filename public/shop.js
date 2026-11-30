import { shapes } from './art.js';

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
