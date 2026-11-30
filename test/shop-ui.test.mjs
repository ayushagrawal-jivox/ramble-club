import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { shapes } from '../public/art.js';

class Element {
  children = []; textContent = ''; hidden = false;
  get childNodes() { return this.children; }
  append(...children) { for (const child of children) child.parent = this; this.children.push(...children); }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  setAttribute() {}
  addEventListener() {}
  after(child) { this.parent?.append(child); }
  remove() { this.parent.children = this.parent.children.filter(x => x !== this); }
  querySelectorAll(tag) { return this.children.flatMap(x => [...(x.tag === tag ? [x] : []), ...x.querySelectorAll(tag)]); }
  cloneNode(deep) { const clone = new Element(); Object.assign(clone, { tag: this.tag, textContent: this.textContent }); if (deep) clone.append(...this.children.map(c => c.cloneNode(true))); return clone; }
}
const tick = () => new Promise(setImmediate);
test('shop clears old identity/prices on tab change and ignores late responses from a prior account', async () => {
  const nodes = new Map(), handlers = new Map(), calls = [];
  const node = id => { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); };
  const element = tag => Object.assign(new Element(), { tag });
  const add = (name, fn) => handlers.set(name, [...handlers.get(name) ?? [], fn]);
  const dispatch = name => { for (const fn of handlers.get(name) ?? []) fn(); };
  node('account-profile').append(node('profile-details'));
  node('account').append(element('a'));
  const document = { visibilityState: 'visible', getElementById: node, createElement: element,
    createElementNS: (_, tag) => element(tag), addEventListener: add };
  // shop.js is a module; run it as a script with its one import supplied.
  const source = readFileSync(new URL('../public/shop.js', import.meta.url), 'utf8').replace("import { shapes } from './art.js';", '');
  runInNewContext(source, {
    shapes, document, window: { addEventListener: add }, location: { href: 'https://shop.example/', reload() {} },
    history: { replaceState() {} }, URL, Intl, fetch: () => new Promise(resolve => calls.push(resolve)),
  });
  const reply = (resolve, name, tier = 'Gold') => resolve({ ok: true, json: async () => ({ items: [],
    shopper: name ? { name, email: name + '@example.test', tier } : null, memberPrices: [] }) });
  reply(calls[0], 'A'); await tick();
  assert.equal(node('profile-details').children[0].children[1].textContent, 'A');
  dispatch('focus'); // This A request is still outstanding when another tab signs in as B.
  document.visibilityState = 'hidden'; dispatch('visibilitychange');
  assert.equal(node('account-profile').hidden, true); assert.equal(node('profile-details').children.length, 0);
  document.visibilityState = 'visible'; dispatch('visibilitychange');
  reply(calls[2], 'B', null); await tick();
  reply(calls[1], 'A'); await tick();
  assert.equal(node('profile-details').children[0].children[1].textContent, 'B');
  dispatch('focus'); reply(calls[3], null); await tick();
  assert.equal(node('account-profile').hidden, true); assert.equal(node('profile-details').children.length, 0);
});
