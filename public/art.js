// Product art, drawn by the shop page and served as /images/{sku}.svg for the feed's product_image.
export const shapes = {
  pack: '<path d="M58 31v-8c0-9 24-9 24 0v8" fill="none" stroke="currentColor" stroke-width="5"/><path d="M39 43c0-10 11-17 29-17h5c18 0 29 8 29 17l7 61c1 11-7 18-15 18H46c-8 0-16-7-15-18z" fill="currentColor"/><path d="M42 62c12 7 45 9 57 0M50 42c7-5 33-5 40 0M46 89c13-5 35-5 49 0v18H46z" fill="none" stroke="#fff9e3" stroke-opacity=".7" stroke-width="2.5"/><path d="M66 63h9v14h-9z" fill="#e6b47b"/>',
  flask: '<path d="M53 44V28c0-5 4-9 9-9h16c5 0 9 4 9 9v16" fill="none" stroke="#4b4135" stroke-width="6"/><path d="M55 35h30l2 12 10 12v48c0 9-5 14-13 14H56c-8 0-13-5-13-14V59l10-12z" fill="currentColor"/><path d="M46 67h48m-48 33h48" stroke="#fff9e3" stroke-opacity=".65" stroke-width="2"/><path d="m56 89 10-13 8 9 5-5 7 9z" fill="#fff9e3" opacity=".76"/>',
  cap: '<path d="M32 78c0-23 14-38 40-38 23 0 36 17 37 38l-24 15-43-4z" fill="currentColor"/><path d="M68 41c-13 7-18 19-18 38m23-38c15 3 24 17 25 36" stroke="#fff9e3" stroke-opacity=".55" stroke-width="2.5" fill="none"/><path d="M31 78c25 15 54 11 77 0 21 4 30 14 24 19-13 12-82 12-102-10-3-3-3-7 1-9" fill="currentColor"/><path d="M33 82c31 18 63 17 90 10" fill="none" stroke="#fff9e3" stroke-opacity=".65" stroke-width="2.3"/>',
  lantern: '<path d="M48 49V37c0-22 44-22 44 0v12" stroke="currentColor" stroke-width="5" fill="none"/><path d="M44 48h52l-7 11v39l11 10v10H40v-10l11-10V59z" fill="currentColor"/><path d="M54 62h32v34H54z" fill="#f2ce91"/><path d="M65 93c-7-7-3-15 6-23-1 6 2 9 5 12s3 8-1 11z" fill="#fff4cd"/><path d="M47 50h46m-47 59h48" stroke="#fff9e3" stroke-opacity=".65" stroke-width="2"/>',
};

// [background, colour] of .product-art in style.css; keep the two in sync.
const palette = { moss: ['#e4e9dc', '#5d755f'], clay: ['#f1e4da', '#a2684a'], sand: ['#eee8d6', '#7c7350'] };

export function artSvg(item) {
  const [background, color] = palette[item.color] ?? palette.moss;
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 140 140" width="560" height="560" color="' + color + '">'
    + '<rect width="140" height="140" fill="' + background + '"/>' + (Object.hasOwn(shapes, item.art) ? shapes[item.art] : '')
    + '</svg>';
}
