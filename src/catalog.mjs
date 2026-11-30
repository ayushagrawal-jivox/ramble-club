const items = [
  ['Daybreak Pack', 'Carry', 9900, 'pack', 'moss', 'A 22-liter daypack for long walks and short weekends.'],
  ['Ridgeline Flask', 'Camp', 4200, 'flask', 'clay', 'A double-wall steel bottle for whichever way you wander.'],
  ['Switchback Cap', 'Wear', 3200, 'cap', 'sand', 'A soft five-panel cap with an adjustable fit.'],
  ['Afterglow Lantern', 'Camp', 5800, 'lantern', 'sand', 'A dimmable camp light with a warm, quiet glow.'],
  ['Pinecrest Pack', 'Carry', 11900, 'pack', 'clay', 'A little extra room for a longer day outside.'],
  ['Creekside Flask', 'Camp', 3600, 'flask', 'moss', 'A compact insulated bottle that fits most side pockets.'],
  ['Meadow Cap', 'Wear', 2900, 'cap', 'moss', 'Breathable cotton for sunny crossings.'],
  ['Nightfall Lantern', 'Camp', 6900, 'lantern', 'clay', 'Broad, soft light for a picnic table or tent.'],
  ['Valley Pack', 'Carry', 7800, 'pack', 'sand', 'A light pack for the essentials.'],
  ['Trailhead Flask', 'Camp', 4800, 'flask', 'sand', 'An easy-carry bottle with a wide mouth.'],
  ['Ridge Cap', 'Wear', 3400, 'cap', 'clay', 'A low-profile cap with a sturdy brim.'],
  ['Ember Lantern', 'Camp', 5200, 'lantern', 'moss', 'Small enough to stash in a jacket pocket.'],
  ['Longway Pack', 'Carry', 13500, 'pack', 'moss', 'A weekend pack with an adjustable harness.'],
  ['Rainbreak Flask', 'Camp', 4500, 'flask', 'clay', 'A leakproof bottle made for rough weather.'],
  ['Field Cap', 'Wear', 2800, 'cap', 'sand', 'A classic twill cap for day-to-day trails.'],
  ['Firefly Lantern', 'Camp', 3800, 'lantern', 'sand', 'A small hanging light for slow evenings.'],
  ['Outpost Pack', 'Carry', 8900, 'pack', 'clay', 'A versatile pack with a clean zip opening.'],
  ['Stillwater Flask', 'Camp', 3900, 'flask', 'moss', 'An insulated steel bottle with a grippy finish.'],
  ['Summit Cap', 'Wear', 3100, 'cap', 'moss', 'A quick-drying cap with a slightly shorter brim.'],
  ['Wayfarer Lantern', 'Camp', 6500, 'lantern', 'clay', 'A warm camp light with a solid carry handle.'],
];

export const catalog = items.map(([name, category, cents, art, color, description], index) => ({
  id: 'SKU-' + (1001 + index), name, category, cents, currency: 'USD', art, color, description, inStock: index !== 19,
}));
const byId = new Map(catalog.map(item => [item.id, item]));
export const tiers = Object.freeze({ Standard: 0, Silver: 5, Gold: 10 });
export const shoppers = new Map([
  ['a11de000-0000-4000-8000-000000001001', { name: 'Alice', tier: 'Gold', points: 1250 }],
  ['a11de000-0000-4000-8000-000000001002', { name: 'Bob', tier: 'Standard' }],
  ['a11de000-0000-4000-8000-000000001003', { name: 'Carol', tier: 'Silver', points: 600 }],
  ['a11de000-0000-4000-8000-000000001004', { name: 'Dave', tier: 'Standard' }],
]);

export function pricesFor(tier, ids) {
  const data = [], errors = [];
  for (const id of new Set(ids)) {
    const item = byId.get(id);
    if (!item) {
      errors.push({ error_id: id, error_code: 'not_found', error_message: 'SKU not found.' });
      continue;
    }
    const memberPrice = Math.round(item.cents * (100 - tiers[tier]) / 100) / 100;
    data.push({ item_id: id, member_price: memberPrice, currency: item.currency, points_earned: Math.floor(memberPrice), in_stock: item.inStock });
  }
  return { status: 'success', generated_at: new Date().toISOString(), data, errors };
}

export function feed(origin) {
  return ['item_id,name,category,price,currency,in_stock,product_image', ...catalog.map(item =>
    [item.id, item.name, item.category, (item.cents / 100).toFixed(2), item.currency, item.inStock, origin + '/images/' + item.id + '.svg'].join(',')
  )].join('\r\n') + '\r\n';
}
