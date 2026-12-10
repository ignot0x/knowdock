import { describe, expect, it } from 'vitest';
import { encodeQr, type QrCode } from '../qr';

// ---------------------------------------------------------------- Tabellen (ISO/IEC 18004)

/** Fehlerkorrektur M: [EC-Codewörter pro Block, Blöcke Gruppe 1, Datencodewörter Gruppe 1, Blöcke Gruppe 2, Datencodewörter Gruppe 2] */
const EC_M: [number, number, number, number, number][] = [
  [10, 1, 16, 0, 0],
  [16, 1, 28, 0, 0],
  [26, 1, 44, 0, 0],
  [18, 2, 32, 0, 0],
  [24, 2, 43, 0, 0],
  [16, 4, 27, 0, 0],
  [18, 4, 31, 0, 0],
  [22, 2, 38, 2, 39],
  [22, 3, 36, 2, 37],
  [26, 4, 43, 1, 44],
  [30, 1, 50, 4, 51],
  [22, 6, 36, 2, 37],
  [22, 8, 37, 1, 38],
  [24, 4, 40, 5, 41],
  [24, 5, 41, 5, 42],
  [28, 7, 45, 3, 46],
  [28, 10, 46, 1, 47],
  [26, 9, 43, 4, 44],
  [26, 3, 44, 11, 45],
  [26, 3, 41, 13, 42],
];

/** Maximale Anzahl Bytes je Version (Byte-Modus, M) */
const CAPACITY = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666];

/** Zentren der Ausrichtungsmuster je Version */
const ALIGN: number[][] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
];

/** Restbits hinter dem letzten Codewort je Version */
const REMAINDER = [0, 7, 7, 7, 7, 7, 0, 0, 0, 0, 0, 0, 0, 3, 3, 3, 3, 3, 3, 3];

/** Suchmuster mit Trennstreifen (8×8, rechts und unten) */
const FINDER = [
  '11111110',
  '10000010',
  '10111010',
  '10111010',
  '10111010',
  '10000010',
  '11111110',
  '00000000',
];

/** Maskenbedingungen (i = Zeile = y, j = Spalte = x) */
const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Versionsinfo ab Version 7 (Tabelle D.1) */
const VERSION_INFO: Record<number, number> = {
  7: 0b000111110010010100,
  8: 0b001000010110111100,
  9: 0b001001101010011001,
  10: 0b001010010011010011,
  11: 0b001011101111110110,
  12: 0b001100011101100010,
  13: 0b001101100001000111,
  14: 0b001110011000001101,
  15: 0b001111100100101000,
  16: 0b010000101101111000,
  17: 0b010001010001011101,
  18: 0b010010101000010111,
  19: 0b010011010100110010,
  20: 0b010100100110100110,
};

const OTPAUTH = 'otpauth://totp/knowdock%3Aanna%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=knowdock&algorithm=SHA1&digits=6&period=30';
const OTPAUTH_LONG = 'otpauth://totp/knowdock%3Aanna.mueller%40example.com?secret=JBSWY3DPEHPK3PXPJBSW&issuer=knowdock&algorithm=SHA1&digits=6&period=30';

/** [Bezeichnung, Text, erwartete Version] */
const ROUND_TRIP: [string, string, number][] = [
  ['1 Zeichen', 'A', 1],
  ['10 Zeichen', 'knowdock-1', 1],
  ['100 Zeichen', ascii(100), 6],
  ['otpauth-URL (118 Bytes)', OTPAUTH, 7],
  ['otpauth-URL (130 Bytes)', OTPAUTH_LONG, 8],
  ['600 Bytes', ascii(600), 19],
  ['UTF-8 mit Umlauten und Emoji', 'Grüße, Wörter – 🎉 Ünïcödé ✓', 3],
];

// ---------------------------------------------------------------- Hilfen

const at = (qr: QrCode, x: number, y: number): number => qr.modules[y * qr.size + x];

/** Deterministischer ASCII-Text mit genau n Bytes. */
function ascii(n: number): string {
  let s = '';
  for (let i = 0; s.length < n; i++) s += String.fromCharCode(33 + ((i * 7) % 94));
  return s.slice(0, n);
}

function dataCodewords(version: number): number {
  const [, n1, d1, n2, d2] = EC_M[version - 1];
  return n1 * d1 + n2 * d2;
}

function totalCodewords(version: number): number {
  const [ecLen, n1, , n2] = EC_M[version - 1];
  return dataCodewords(version) + ecLen * (n1 + n2);
}

/** Formatinfo: Zellen je Kopie in Bitreihenfolge (Bit 0 zuerst). */
function formatCells(size: number): [number, number][][] {
  const first: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  const second: [number, number][] = [];
  for (let i = 0; i < 8; i++) second.push([size - 1 - i, 8]);
  for (let i = 8; i < 15; i++) second.push([8, size - 15 + i]);
  return [first, second];
}

/** Versionsinfo: Zellen je Kopie in Bitreihenfolge (Bit 0 zuerst). */
function versionCells(size: number): [number, number][][] {
  const topRight: [number, number][] = [];
  const bottomLeft: [number, number][] = [];
  for (let i = 0; i < 18; i++) {
    topRight.push([size - 11 + (i % 3), Math.floor(i / 3)]);
    bottomLeft.push([Math.floor(i / 3), size - 11 + (i % 3)]);
  }
  return [topRight, bottomLeft];
}

/** Liest die Module an den Zellen als Zahl (Bit i an Zelle i). */
function readBits(qr: QrCode, cells: [number, number][]): number {
  let bits = 0;
  cells.forEach(([x, y], i) => {
    bits |= at(qr, x, y) << i;
  });
  return bits;
}

/** 15 Formatbits zu (Stufe, Maske): BCH(15,5) mit Generator 0x537, XOR-Maske 0x5412. */
function formatBits(level: number, mask: number): number {
  const data = (level << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** 18 Versionsbits: BCH(18,6) mit Generator 0x1F25. */
function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

/** Maske des Symbols (aus der Formatinfo). */
function maskOf(qr: QrCode): number {
  return ((readBits(qr, formatCells(qr.size)[0]) ^ 0x5412) >>> 10) & 0b111;
}

/** Würde ein Ausrichtungsmuster mit Zentrum (cx, cy) in einer Suchmuster-Ecke liegen? */
function overlapsFinder(cx: number, cy: number, size: number): boolean {
  const left = cx <= 9;
  const top = cy <= 9;
  const right = cx >= size - 10;
  const bottom = cy >= size - 10;
  return (left && top) || (right && top) || (left && bottom);
}

/** Zentren der tatsächlich gezeichneten Ausrichtungsmuster. */
function alignmentCenters(qr: QrCode): [number, number][] {
  const out: [number, number][] = [];
  for (const cx of ALIGN[qr.version - 1]) {
    for (const cy of ALIGN[qr.version - 1]) {
      if (!overlapsFinder(cx, cy, qr.size)) out.push([cx, cy]);
    }
  }
  return out;
}

/** Markiert alle Funktionsmodule (1) – dort liegen keine Daten. */
function functionMap(qr: QrCode): Uint8Array {
  const { size } = qr;
  const func = new Uint8Array(size * size);
  const mark = (x: number, y: number): void => {
    func[y * size + x] = 1;
  };
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      mark(x, y);
      mark(size - 1 - x, y);
      mark(x, size - 1 - y);
    }
  }
  for (let i = 0; i < size; i++) {
    mark(i, 6);
    mark(6, i);
  }
  for (const [cx, cy] of alignmentCenters(qr)) {
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) mark(cx + dx, cy + dy);
  }
  for (const copy of formatCells(size)) for (const [x, y] of copy) mark(x, y);
  mark(8, size - 8); // dunkles Modul
  if (qr.version >= 7) for (const copy of versionCells(size)) for (const [x, y] of copy) mark(x, y);
  return func;
}

/** Liest alle Datenmodule in Zickzack-Reihenfolge und macht die Maske rückgängig. */
function readDataBits(qr: QrCode, func: Uint8Array): number[] {
  const { size } = qr;
  const mask = MASKS[maskOf(qr)];
  const bits: number[] = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Spalte 6 ist Taktmuster
    for (let i = 0; i < size; i++) {
      const y = upward ? size - 1 - i : i;
      for (let x = right; x >= right - 1; x--) {
        if (!func[y * size + x]) bits.push(at(qr, x, y) ^ (mask(x, y) ? 1 : 0));
      }
    }
    upward = !upward;
  }
  return bits;
}

/** Löst die Verschränkung in Blöcke aus Daten- und EC-Codewörtern auf. */
function deinterleave(codewords: Uint8Array, version: number): Uint8Array[] {
  const [ecLen, n1, d1, n2, d2] = EC_M[version - 1];
  const lens = [...Array<number>(n1).fill(d1), ...Array<number>(n2).fill(d2)];
  const blocks = lens.map((len) => new Uint8Array(len + ecLen));
  let pos = 0;
  for (let i = 0; i < Math.max(d1, d2); i++) {
    for (let b = 0; b < blocks.length; b++) if (i < lens[b]) blocks[b][i] = codewords[pos++];
  }
  for (let i = 0; i < ecLen; i++) {
    for (let b = 0; b < blocks.length; b++) blocks[b][lens[b] + i] = codewords[pos++];
  }
  expect(pos).toBe(codewords.length);
  return blocks;
}

// GF(256) zum Primitivpolynom 0x11D
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

/** Syndrome S_j = c(α^j) eines Blocks (Hornerschema) – alle 0 ⇔ gültiges Reed–Solomon-Codewort. */
function syndromes(block: Uint8Array, ecLen: number): number[] {
  const out: number[] = [];
  for (let j = 0; j < ecLen; j++) {
    let s = 0;
    for (const c of block) s = mul(s, EXP[j]) ^ c;
    out.push(s);
  }
  return out;
}

/** Nutzdaten der Blöcke (ohne EC) in Blockreihenfolge. */
function payloadCodewords(blocks: Uint8Array[], version: number): Uint8Array {
  const ecLen = EC_M[version - 1][0];
  const lens = blocks.map((b) => b.length - ecLen);
  const out = new Uint8Array(lens.reduce((a, b) => a + b, 0));
  let pos = 0;
  blocks.forEach((block, i) => {
    out.set(block.subarray(0, lens[i]), pos);
    pos += lens[i];
  });
  return out;
}

/** Liest Modus, Zeichenanzahl und Nutzbytes und prüft Terminator sowie Füllbytes. */
function readPayload(data: Uint8Array, version: number): Uint8Array {
  const total = data.length * 8;
  let pos = 0;
  const read = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++, pos++) v = (v << 1) | ((data[pos >>> 3] >>> (7 - (pos & 7))) & 1);
    return v;
  };
  expect(read(4)).toBe(0b0100); // Byte-Modus
  const count = read(version < 10 ? 8 : 16);
  const bytes = new Uint8Array(count);
  for (let i = 0; i < count; i++) bytes[i] = read(8);
  expect(read(Math.min(4, total - pos))).toBe(0); // Terminator
  while (pos % 8 !== 0) expect(read(1)).toBe(0); // auf Bytegrenze
  for (let k = 0; pos < total; k++) expect(read(8)).toBe(k % 2 === 0 ? 0xec : 0x11); // Füllbytes
  return bytes;
}

/** Dekodiert ein Symbol ohne Fehlerkorrektur: Blöcke (RS-geprüft) und Nutzbytes. */
function decode(qr: QrCode): { blocks: Uint8Array[]; bytes: Uint8Array } {
  const bits = readDataBits(qr, functionMap(qr));
  const rest = bits.length % 8;
  expect(rest).toBe(REMAINDER[qr.version - 1]);
  expect(bits.slice(bits.length - rest)).toEqual(new Array<number>(rest).fill(0));
  const codewords = new Uint8Array(bits.length >> 3);
  expect(codewords.length).toBe(totalCodewords(qr.version));
  for (let i = 0; i < codewords.length; i++) {
    for (let k = 0; k < 8; k++) codewords[i] = (codewords[i] << 1) | bits[i * 8 + k];
  }
  const blocks = deinterleave(codewords, qr.version);
  const ecLen = EC_M[qr.version - 1][0];
  for (const block of blocks) expect(syndromes(block, ecLen)).toEqual(new Array<number>(ecLen).fill(0));
  return { blocks, bytes: readPayload(payloadCodewords(blocks, qr.version), qr.version) };
}

function matches(get: (i: number) => number, start: number, pattern: number): boolean {
  for (let k = 0; k < 11; k++) if (get(start + k) !== ((pattern >>> (10 - k)) & 1)) return false;
  return true;
}

/** Strafpunkte nach ISO 18004 (N1–N4). */
function penalty(modules: Uint8Array, size: number): number {
  let score = 0;
  for (const step of [1, size]) {
    // Zeilen (Schrittweite 1) und Spalten (Schrittweite size)
    for (let line = 0; line < size; line++) {
      const start = step === 1 ? line * size : line;
      const get = (i: number): number => modules[start + i * step];
      // N1: Läufe gleicher Farbe ab 5 → 3 + (Länge − 5)
      let run = 1;
      for (let i = 1; i < size; i++) {
        if (get(i) === get(i - 1)) {
          run++;
          if (run >= 5) score += run === 5 ? 3 : 1;
        } else {
          run = 1;
        }
      }
      // N3: 1:1:3:1:1 mit 4 hellen Modulen davor oder danach
      for (let i = 0; i + 11 <= size; i++) {
        if (matches(get, i, 0b10111010000) || matches(get, i, 0b00001011101)) score += 40;
      }
    }
  }
  // N2: 2×2-Blöcke gleicher Farbe
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const i = y * size + x;
      if (modules[i] === modules[i + 1] && modules[i] === modules[i + size] && modules[i] === modules[i + size + 1]) score += 3;
    }
  }
  // N4: Anteil dunkler Module – 50 ± 5 % sind frei, jede weiteren angefangenen 5 % kosten 10 Punkte
  let dark = 0;
  for (const m of modules) dark += m;
  const total = size * size;
  return score + Math.max(0, Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
}

// ---------------------------------------------------------------- Struktur

describe('Struktur', () => {
  for (let v = 1; v <= 20; v++) {
    it(`Version ${v}: Größe, Such-, Takt- und Ausrichtungsmuster, dunkles Modul`, () => {
      const qr = encodeQr(ascii(CAPACITY[v - 1]));
      expect(qr.version).toBe(v);
      expect(qr.size).toBe(17 + 4 * v);
      expect(qr.modules.length).toBe(qr.size * qr.size);
      expect(qr.modules.every((m) => m === 0 || m === 1)).toBe(true);

      // Suchmuster mit Trennstreifen in drei Ecken (Trennstreifen zeigt zur Symbolmitte)
      const corners: [number, number, boolean, boolean][] = [[0, 0, false, false], [qr.size - 8, 0, true, false], [0, qr.size - 8, false, true]];
      for (const [x0, y0, flipX, flipY] of corners) {
        for (let dy = 0; dy < 8; dy++) {
          for (let dx = 0; dx < 8; dx++) {
            const expected = FINDER[flipY ? 7 - dy : dy][flipX ? 7 - dx : dx];
            expect(at(qr, x0 + dx, y0 + dy)).toBe(Number(expected));
          }
        }
      }

      // Taktmuster: Zeile 6 und Spalte 6, dunkel an geraden Koordinaten
      const centers = alignmentCenters(qr);
      const inAlignment = (x: number, y: number): boolean => centers.some(([cx, cy]) => Math.abs(x - cx) <= 2 && Math.abs(y - cy) <= 2);
      for (let i = 8; i < qr.size - 8; i++) {
        if (!inAlignment(i, 6)) expect(at(qr, i, 6)).toBe(i % 2 === 0 ? 1 : 0);
        if (!inAlignment(6, i)) expect(at(qr, 6, i)).toBe(i % 2 === 0 ? 1 : 0);
      }

      // Ausrichtungsmuster: alle Positionen außerhalb der Suchmuster-Ecken
      if (v >= 2) expect(centers.length).toBe(ALIGN[v - 1].length ** 2 - 3);
      for (const [cx, cy] of centers) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const ring = Math.max(Math.abs(dx), Math.abs(dy));
            expect(at(qr, cx + dx, cy + dy)).toBe(ring === 2 || ring === 0 ? 1 : 0);
          }
        }
      }

      // dunkles Modul
      expect(at(qr, 8, 4 * v + 9)).toBe(1);
    });
  }

  it('Anzahl der Datenmodule passt zu Codewörtern und Restbits', () => {
    for (let v = 1; v <= 20; v++) {
      const qr = encodeQr(ascii(CAPACITY[v - 1]));
      let data = 0;
      for (const f of functionMap(qr)) if (!f) data++;
      expect(data).toBe(8 * totalCodewords(v) + REMAINDER[v - 1]);
    }
  });
});

// ---------------------------------------------------------------- Format- und Versionsinfo

describe('Formatinfo', () => {
  it('bekannte Werte: Stufe M und Stufe L, jeweils Maske 0', () => {
    expect(formatBits(0b00, 0)).toBe(0b101010000010010);
    expect(formatBits(0b01, 0)).toBe(0b111011111000100);
  });

  it('beide Kopien identisch, Stufe M, gültige BCH-Prüfbits', () => {
    for (const [, text] of ROUND_TRIP) {
      const qr = encodeQr(text);
      const [first, second] = formatCells(qr.size).map((cells) => readBits(qr, cells));
      expect(first).toBe(second);
      const raw = first ^ 0x5412; // XOR-Maske der Formatinfo entfernen
      expect(raw >>> 13).toBe(0b00); // Stufe M
      expect(formatBits(raw >>> 13, (raw >>> 10) & 0b111)).toBe(first);
    }
  });
});

describe('Versionsinfo', () => {
  it('BCH(18,6) liefert die bekannten Werte', () => {
    for (let v = 7; v <= 20; v++) expect(versionBits(v)).toBe(VERSION_INFO[v]);
  });

  it('ab Version 7 vorhanden, beide Kopien identisch', () => {
    for (let v = 7; v <= 20; v++) {
      const qr = encodeQr(ascii(CAPACITY[v - 1]));
      const [topRight, bottomLeft] = versionCells(qr.size).map((cells) => readBits(qr, cells));
      expect(topRight).toBe(bottomLeft);
      expect(topRight).toBe(VERSION_INFO[v]);
    }
  });
});

// ---------------------------------------------------------------- Round-Trip

describe('Round-Trip', () => {
  for (const [name, text, version] of ROUND_TRIP) {
    it(name, () => {
      const qr = encodeQr(text);
      expect(qr.version).toBe(version);
      const { bytes } = decode(qr);
      expect(bytes).toEqual(new TextEncoder().encode(text));
      expect(new TextDecoder().decode(bytes)).toBe(text);
    });
  }

  it('alle Versionen 1–20 mit maximaler Füllung', () => {
    for (let v = 1; v <= 20; v++) {
      const text = ascii(CAPACITY[v - 1]);
      const qr = encodeQr(text);
      expect(qr.version).toBe(v);
      const { blocks, bytes } = decode(qr);
      expect(blocks.length).toBe(EC_M[v - 1][1] + EC_M[v - 1][3]);
      expect(new TextDecoder().decode(bytes)).toBe(text);
    }
  });
});

// ---------------------------------------------------------------- Masken

describe('Masken', () => {
  it('die gewählte Maske hat die wenigsten Strafpunkte', () => {
    for (const [, text] of ROUND_TRIP) {
      const qr = encodeQr(text);
      const { size } = qr;
      const func = functionMap(qr);
      // Maske rückgängig machen; Format- und Versionsinfo sind bei der Bewertung noch leer
      const base = Uint8Array.from(qr.modules);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          if (!func[y * size + x]) base[y * size + x] ^= MASKS[maskOf(qr)](x, y) ? 1 : 0;
        }
      }
      for (const copy of formatCells(size)) for (const [x, y] of copy) base[y * size + x] = 0;
      if (qr.version >= 7) for (const copy of versionCells(size)) for (const [x, y] of copy) base[y * size + x] = 0;

      const score = (mask: number): number => {
        const masked = Uint8Array.from(base);
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) {
            if (!func[y * size + x]) masked[y * size + x] ^= MASKS[mask](x, y) ? 1 : 0;
          }
        }
        return penalty(masked, size);
      };
      const chosen = score(maskOf(qr));
      for (let mask = 0; mask < 8; mask++) expect(chosen).toBeLessThanOrEqual(score(mask));
    }
  });
});

// ---------------------------------------------------------------- Version, Determinismus, Grenzen

describe('Version und Grenzen', () => {
  it('deterministisch', () => {
    const a = encodeQr(OTPAUTH);
    const b = encodeQr(OTPAUTH);
    expect(a.version).toBe(b.version);
    expect(a.size).toBe(b.size);
    expect(a.modules).toEqual(b.modules);
  });

  it('kleinste passende Version an den Kapazitätsgrenzen', () => {
    expect(encodeQr(ascii(14)).version).toBe(1);
    expect(encodeQr(ascii(15)).version).toBe(2);
    expect(encodeQr(ascii(106)).version).toBe(6);
    expect(encodeQr(ascii(107)).version).toBe(7);
    for (let v = 1; v < 20; v++) {
      expect(encodeQr(ascii(CAPACITY[v - 1])).version).toBe(v);
      expect(encodeQr(ascii(CAPACITY[v - 1] + 1)).version).toBe(v + 1);
    }
  });

  it('leerer Text und Überlänge werfen', () => {
    expect(() => encodeQr('')).toThrow();
    expect(encodeQr(ascii(666)).version).toBe(20);
    expect(() => encodeQr(ascii(667))).toThrow();
    expect(encodeQr('ä'.repeat(333)).version).toBe(20); // 666 Bytes
    expect(() => encodeQr('ä'.repeat(334))).toThrow(); // 668 Bytes
  });
});
