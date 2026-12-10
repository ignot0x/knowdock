/**
 * QR-Code-Encoder (ISO/IEC 18004): Byte-Modus (UTF-8), Fehlerkorrektur M, Versionen 1–20, alle 8 Masken.
 * Reine Rechenlogik ohne DOM – läuft im Browser, im Worker und in Node.
 */

export interface QrCode {
  /** Version 1–20 */
  version: number;
  /** Kantenlänge in Modulen (17 + 4·Version) */
  size: number;
  /** size×size Module, zeilenweise (Index = y·size + x): 1 = dunkel, 0 = hell. Ohne Ruhezone. */
  modules: Uint8Array;
}

const MAX_VERSION = 20;
const MODE_BYTE = 0b0100;
/** Indikatorbits der Fehlerkorrekturstufe M */
const LEVEL_M = 0b00;

/**
 * Fehlerkorrektur M je Version: [EC-Codewörter pro Block, Blöcke Gruppe 1, Datencodewörter Gruppe 1,
 * Blöcke Gruppe 2, Datencodewörter Gruppe 2]
 */
const EC_M = [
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
] as const;

// ---------------------------------------------------------------- GF(256) und Reed–Solomon

// Exp-/Log-Tabellen zum Primitivpolynom 0x11D (α = 2)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  GF_EXP[i] = x;
  GF_LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

/** Generatorpolynom ∏(x − α^i) für i < degree, Koeffizienten von x^(degree−1) bis x^0 (ohne führende 1). */
function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]; // × x
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]); // × α^i
    }
    poly = next;
  }
  return poly.subarray(1);
}

/** EC-Codewörter: Rest von data(x)·x^degree bei Division durch das Generatorpolynom. */
function rsEncode(data: Uint8Array, generator: Uint8Array): Uint8Array {
  const rem = new Uint8Array(generator.length);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[rem.length - 1] = 0;
    for (let j = 0; j < rem.length; j++) rem[j] ^= gfMul(generator[j], factor);
  }
  return rem;
}

// ---------------------------------------------------------------- Nutzdaten

/** Bits des Zeichenanzahl-Indikators im Byte-Modus */
function countBits(version: number): number {
  return version < 10 ? 8 : 16;
}

/** Datencodewörter der Version (ohne EC) */
function dataLength(version: number): number {
  const [, n1, d1, n2, d2] = EC_M[version - 1];
  return n1 * d1 + n2 * d2;
}

/** Kleinste Version, in die die Nutzbytes passen. */
function pickVersion(byteCount: number): number {
  for (let v = 1; v <= MAX_VERSION; v++) {
    // 4 Modusbits + Zeichenanzahl + Nutzbytes
    if (4 + countBits(v) + byteCount * 8 <= dataLength(v) * 8) return v;
  }
  throw new Error(`QR: Text ist zu lang (maximal ${dataLength(MAX_VERSION)} Bytes)`);
}

/** Schreibt `bits` Bits (MSB zuerst) ab Bitposition `pos` und liefert die neue Position. */
function writeBits(out: Uint8Array, pos: number, value: number, bits: number): number {
  for (let i = bits - 1; i >= 0; i--) {
    if ((value >>> i) & 1) out[pos >>> 3] |= 0x80 >>> (pos & 7);
    pos++;
  }
  return pos;
}

/** Datencodewörter: Modus, Zeichenanzahl, Nutzbytes, Terminator, Füllbytes. */
function encodeData(bytes: Uint8Array, version: number, length: number): Uint8Array {
  const out = new Uint8Array(length); // 0-initialisiert: Terminator- und Füllbits sind 0
  let pos = writeBits(out, 0, MODE_BYTE, 4);
  pos = writeBits(out, pos, bytes.length, countBits(version));
  for (let i = 0; i < bytes.length; i++) pos = writeBits(out, pos, bytes[i], 8);
  pos = Math.min(pos + 4, length * 8); // Terminator: höchstens 4 Null-Bits
  const pad = (pos + 7) >>> 3; // auf Bytegrenze auffüllen
  for (let i = pad; i < length; i++) out[i] = (i - pad) % 2 === 0 ? 0xec : 0x11;
  return out;
}

interface Block {
  data: Uint8Array;
  ec: Uint8Array;
}

/** Teilt die Datencodewörter in Blöcke und berechnet je Block die EC-Codewörter. */
function splitBlocks(data: Uint8Array, version: number): Block[] {
  const [ecLen, n1, d1, n2, d2] = EC_M[version - 1];
  const generator = rsGenerator(ecLen);
  const blocks: Block[] = [];
  let pos = 0;
  for (let i = 0; i < n1 + n2; i++) {
    const len = i < n1 ? d1 : d2;
    const block = data.subarray(pos, pos + len);
    pos += len;
    blocks.push({ data: block, ec: rsEncode(block, generator) });
  }
  return blocks;
}

/** Verschränkt Daten- und EC-Codewörter der Blöcke zur Reihenfolge im Symbol. */
function interleave(blocks: Block[]): Uint8Array {
  const ecLen = blocks[0].ec.length;
  const maxData = Math.max(...blocks.map((b) => b.data.length));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.data.length + ecLen, 0));
  let pos = 0;
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) if (i < b.data.length) out[pos++] = b.data[i];
  }
  for (let i = 0; i < ecLen; i++) {
    for (const b of blocks) out[pos++] = b.ec[i];
  }
  return out;
}

// ---------------------------------------------------------------- Matrix

interface Matrix {
  size: number;
  /** 1 = dunkel */
  modules: Uint8Array;
  /** 1 = Funktionsmodul (wird nicht maskiert und trägt keine Daten) */
  func: Uint8Array;
}

function setModule(m: Matrix, x: number, y: number, dark: boolean): void {
  const i = y * m.size + x;
  m.modules[i] = dark ? 1 : 0;
  m.func[i] = 1;
}

/**
 * Suchmuster (7×7) mit Trennstreifen (8×8) im Block ab (x0, y0).
 * flipX/flipY legen den Trennstreifen auf die zur Symbolmitte zeigende Seite.
 */
function drawFinder(m: Matrix, x0: number, y0: number, flipX: boolean, flipY: boolean): void {
  for (let dy = 0; dy < 8; dy++) {
    for (let dx = 0; dx < 8; dx++) {
      const fx = flipX ? 7 - dx : dx;
      const fy = flipY ? 7 - dy : dy;
      const ring = Math.max(Math.abs(fx - 3), Math.abs(fy - 3)); // 3 = Außenring, 4 = Trennstreifen
      setModule(m, x0 + dx, y0 + dy, ring === 3 || ring < 2);
    }
  }
}

/** Ausrichtungsmuster (5×5) mit Zentrum (cx, cy). */
function drawAlignment(m: Matrix, cx: number, cy: number): void {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      setModule(m, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
}

/** Zentren der Ausrichtungsmuster (aufsteigend): erstes 6, letztes size − 7, dazwischen gleiche Abstände. */
function alignCenters(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((4 * version + 4) / (2 * count - 2)) * 2;
  const first = 4 * version + 10 - (count - 2) * step; // kleinstes Zentrum nach der 6
  const centers = [6];
  for (let i = 0; i < count - 1; i++) centers.push(first + i * step);
  return centers;
}

/** Zellen der 15 Formatbits je Kopie (oben links, oben rechts/unten links), in Bitreihenfolge 0..14. */
function formatCells(size: number): [number, number][][] {
  const first: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  const second: [number, number][] = [];
  for (let i = 0; i < 8; i++) second.push([size - 1 - i, 8]);
  for (let i = 8; i < 15; i++) second.push([8, size - 15 + i]);
  return [first, second];
}

/** Zellen der 18 Versionsbits je Kopie (oben rechts, unten links), in Bitreihenfolge 0..17. */
function versionCells(size: number): [number, number][][] {
  const topRight: [number, number][] = [];
  const bottomLeft: [number, number][] = [];
  for (let i = 0; i < 18; i++) {
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    topRight.push([a, b]);
    bottomLeft.push([b, a]);
  }
  return [topRight, bottomLeft];
}

/** Zeichnet die Funktionsmuster und reserviert die Bereiche für Format- und Versionsinfo. */
function drawFunctionPatterns(m: Matrix, version: number): void {
  const { size } = m;
  drawFinder(m, 0, 0, false, false);
  drawFinder(m, size - 8, 0, true, false);
  drawFinder(m, 0, size - 8, false, true);
  // Taktmuster: Zeile 6 und Spalte 6 zwischen den Suchmustern
  for (let i = 8; i < size - 8; i++) {
    setModule(m, i, 6, i % 2 === 0);
    setModule(m, 6, i, i % 2 === 0);
  }
  // Ausrichtungsmuster – die drei in den Suchmuster-Ecken entfallen
  const centers = alignCenters(version);
  const last = centers.length - 1;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      drawAlignment(m, centers[i], centers[j]);
    }
  }
  setModule(m, 8, size - 8, true); // dunkles Modul
  for (const copy of formatCells(size)) for (const [x, y] of copy) setModule(m, x, y, false);
  if (version >= 7) for (const copy of versionCells(size)) for (const [x, y] of copy) setModule(m, x, y, false);
}

/** Trägt die Codewörter im Zickzack ein: zwei Spalten breit, von unten rechts nach oben links. */
function placeData(m: Matrix, codewords: Uint8Array): void {
  const { size, modules, func } = m;
  let bit = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Spalte 6 ist Taktmuster
    for (let i = 0; i < size; i++) {
      const y = upward ? size - 1 - i : i;
      for (let x = right; x >= right - 1; x--) {
        const idx = y * size + x;
        if (func[idx] || bit >= codewords.length * 8) continue; // Restbits bleiben hell
        modules[idx] = (codewords[bit >>> 3] >>> (7 - (bit & 7))) & 1;
        bit++;
      }
    }
    upward = !upward;
  }
}

// ---------------------------------------------------------------- Format- und Versionsinfo (BCH)

/** 15 Formatbits: 5 Datenbits (Stufe + Maske) mit BCH(15,5)-Prüfbits, XOR-Maske 0x5412. */
function formatBits(mask: number): number {
  const data = (LEVEL_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** 18 Versionsbits: 6 Datenbits mit BCH(18,6)-Prüfbits. */
function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

/** Schreibt Format- und Versionsinfo in die reservierten Bereiche. */
function drawInfoBits(m: Matrix, version: number, mask: number): void {
  const format = formatBits(mask);
  for (const copy of formatCells(m.size)) {
    for (let i = 0; i < copy.length; i++) setModule(m, copy[i][0], copy[i][1], ((format >>> i) & 1) === 1);
  }
  if (version < 7) return;
  const info = versionBits(version);
  for (const copy of versionCells(m.size)) {
    for (let i = 0; i < copy.length; i++) setModule(m, copy[i][0], copy[i][1], ((info >>> i) & 1) === 1);
  }
}

// ---------------------------------------------------------------- Masken

/** Maskenbit für Modul (x, y): 1 = Modul wird invertiert. */
function maskBit(mask: number, x: number, y: number): number {
  const p = x * y;
  switch (mask) {
    case 0: return (x + y) % 2 === 0 ? 1 : 0;
    case 1: return y % 2 === 0 ? 1 : 0;
    case 2: return x % 3 === 0 ? 1 : 0;
    case 3: return (x + y) % 3 === 0 ? 1 : 0;
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0 ? 1 : 0;
    case 5: return (p % 2) + (p % 3) === 0 ? 1 : 0;
    case 6: return ((p % 2) + (p % 3)) % 2 === 0 ? 1 : 0;
    default: return ((x + y) % 2 + (p % 3)) % 2 === 0 ? 1 : 0;
  }
}

/** Wendet die Maske auf alle Datenmodule an (zweimal = rückgängig). */
function applyMask(m: Matrix, mask: number): void {
  const { size, modules, func } = m;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (!func[i]) modules[i] ^= maskBit(mask, x, y);
    }
  }
}

/** N1 + N3 für eine Zeile oder Spalte. */
function linePenalty(line: Uint8Array): number {
  let score = 0;
  let run = 1;
  for (let i = 1; i < line.length; i++) {
    if (line[i] === line[i - 1]) {
      run++;
      if (run === 5) score += 3; // N1: 3 + (Länge − 5) je Lauf ab 5
      else if (run > 5) score++;
    } else {
      run = 1;
    }
  }
  // N3: 1:1:3:1:1 mit 4 hellen Modulen davor oder danach
  for (let i = 0; i + 11 <= line.length; i++) {
    if (isPattern(line, i, 0b10111010000) || isPattern(line, i, 0b00001011101)) score += 40;
  }
  return score;
}

function isPattern(line: Uint8Array, start: number, pattern: number): boolean {
  for (let k = 0; k < 11; k++) {
    if (line[start + k] !== ((pattern >>> (10 - k)) & 1)) return false;
  }
  return true;
}

/** Strafpunkte nach ISO 18004 (N1–N4) – kleiner ist besser. */
function penalty(m: Matrix): number {
  const { size, modules } = m;
  const line = new Uint8Array(size);
  let score = 0;
  for (const columns of [false, true]) {
    for (let n = 0; n < size; n++) {
      for (let i = 0; i < size; i++) line[i] = columns ? modules[i * size + n] : modules[n * size + i];
      score += linePenalty(line);
    }
  }
  // N2: 2×2-Blöcke gleicher Farbe
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const i = y * size + x;
      const v = modules[i];
      if (v === modules[i + 1] && v === modules[i + size] && v === modules[i + size + 1]) score += 3;
    }
  }
  // N4: Anteil dunkler Module – 50 ± 5 % sind frei, jede weiteren angefangenen 5 % kosten 10 Punkte
  let dark = 0;
  for (let i = 0; i < modules.length; i++) dark += modules[i];
  const total = modules.length;
  return score + Math.max(0, Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
}

// ---------------------------------------------------------------- API

/**
 * Kodiert `text` als QR-Code (Byte-Modus, UTF-8, Fehlerkorrektur M, kleinste passende Version 1–20).
 * Wirft bei leerem Text oder wenn er nicht in Version 20 passt (666 Bytes).
 */
export function encodeQr(text: string): QrCode {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length === 0) throw new Error('QR: leerer Text');
  const version = pickVersion(bytes.length);
  const codewords = interleave(splitBlocks(encodeData(bytes, version, dataLength(version)), version));

  const size = 17 + 4 * version;
  const m: Matrix = { size, modules: new Uint8Array(size * size), func: new Uint8Array(size * size) };
  drawFunctionPatterns(m, version);
  placeData(m, codewords);

  // beste Maske wählen (Format- und Versionsinfo sind dabei noch leer)
  let best = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(m, mask);
    const score = penalty(m);
    applyMask(m, mask);
    if (score < bestScore) {
      bestScore = score;
      best = mask;
    }
  }
  applyMask(m, best);
  drawInfoBits(m, version, best);

  return { version, size, modules: m.modules };
}
