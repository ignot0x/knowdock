// Erzeugt web/public/icons/{icon.svg,icon-192.png,icon-512.png,maskable-512.png} ohne npm-Pakete.
// Aufruf: node gen-icons.mjs <ziel-ordner>
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2];
const BG = [0x0e, 0x0f, 0x11];
const ACC = [0xc6, 0xff, 0x3d];
// Block-Monogramm „k" auf 5×7-Raster (1 = Akzent)
const K = ['10000', '10000', '10011', '10110', '11100', '10110', '10011'];

/** Rechtecke in Icon-Koordinaten (0..1) – gemeinsame Quelle für SVG und PNG */
function rects(safe) {
  const cols = 5, rows = 7;
  const cell = safe / rows; // Höhe füllt die sichere Zone
  const w = cols * cell, h = rows * cell;
  const x0 = (1 - w) / 2, y0 = (1 - h) / 2;
  const r = [];
  K.forEach((row, y) => [...row].forEach((c, x) => c === '1' && r.push([x0 + x * cell, y0 + y * cell, cell, cell])));
  return r;
}

function svg(safe) {
  const S = 512;
  const rs = rects(safe).map(([x, y, w, h]) => `<rect x="${(x * S).toFixed(2)}" y="${(y * S).toFixed(2)}" width="${(w * S).toFixed(2)}" height="${(h * S).toFixed(2)}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" shape-rendering="crispEdges"><rect width="${S}" height="${S}" fill="#0e0f11"/><g fill="#c6ff3d">${rs}</g></svg>\n`;
}

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, safe) {
  const px = Buffer.alloc(size * size * 3);
  for (let i = 0; i < size * size; i++) px.set(BG, i * 3);
  for (const [x, y, w, h] of rects(safe)) {
    const xa = Math.round(x * size), xb = Math.round((x + w) * size);
    const ya = Math.round(y * size), yb = Math.round((y + h) * size);
    for (let yy = ya; yy < yb; yy++) for (let xx = xa; xx < xb; xx++) px.set(ACC, (yy * size + xx) * 3);
  }
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0; // Filter: none
    px.copy(raw, y * (size * 3 + 1) + 1, y * size * 3, (y + 1) * size * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // Bit-Tiefe
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

writeFileSync(join(out, 'icon.svg'), svg(0.62));
writeFileSync(join(out, 'icon-192.png'), png(192, 0.62));
writeFileSync(join(out, 'icon-512.png'), png(512, 0.62));
// maskable: Motiv innerhalb der 80-%-Safe-Zone, kleiner
writeFileSync(join(out, 'maskable-512.png'), png(512, 0.5));
console.log('ok');
