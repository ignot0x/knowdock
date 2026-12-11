/**
 * QR code encoder (ISO/IEC 18004): byte mode (UTF-8), error correction M, versions 1–20, all 8 masks.
 * Pure computation without DOM – runs in the browser, in a worker and in Node.
 */

export interface QrCode {
  /** Version 1–20 */
  version: number;
  /** Side length in modules (17 + 4·version) */
  size: number;
  /** size×size modules, row by row (index = y·size + x): 1 = dark, 0 = light. Without quiet zone. */
  modules: Uint8Array;
}

const MAX_VERSION = 20;
const MODE_BYTE = 0b0100;
/** Indicator bits of error correction level M */
const LEVEL_M = 0b00;

/**
 * Error correction M per version: [EC codewords per block, blocks group 1, data codewords group 1,
 * blocks group 2, data codewords group 2]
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

// ---------------------------------------------------------------- GF(256) and Reed–Solomon

// exp/log tables for primitive polynomial 0x11D (α = 2)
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

/** Generator polynomial ∏(x − α^i) for i < degree, coefficients from x^(degree−1) to x^0 (without leading 1). */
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

/** EC codewords: remainder of data(x)·x^degree divided by the generator polynomial. */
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

// ---------------------------------------------------------------- Payload

/** Bits of the character count indicator in byte mode */
function countBits(version: number): number {
  return version < 10 ? 8 : 16;
}

/** Data codewords of the version (without EC) */
function dataLength(version: number): number {
  const [, n1, d1, n2, d2] = EC_M[version - 1];
  return n1 * d1 + n2 * d2;
}

/** Smallest version that fits the payload bytes. */
function pickVersion(byteCount: number): number {
  for (let v = 1; v <= MAX_VERSION; v++) {
    // 4 mode bits + character count + payload bytes
    if (4 + countBits(v) + byteCount * 8 <= dataLength(v) * 8) return v;
  }
  throw new Error(`QR: text is too long (at most ${dataLength(MAX_VERSION)} bytes)`);
}

/** Writes `bits` bits (MSB first) from bit position `pos` and returns the new position. */
function writeBits(out: Uint8Array, pos: number, value: number, bits: number): number {
  for (let i = bits - 1; i >= 0; i--) {
    if ((value >>> i) & 1) out[pos >>> 3] |= 0x80 >>> (pos & 7);
    pos++;
  }
  return pos;
}

/** Data codewords: mode, character count, payload bytes, terminator, pad bytes. */
function encodeData(bytes: Uint8Array, version: number, length: number): Uint8Array {
  const out = new Uint8Array(length); // zero-initialized: terminator and pad bits are 0
  let pos = writeBits(out, 0, MODE_BYTE, 4);
  pos = writeBits(out, pos, bytes.length, countBits(version));
  for (let i = 0; i < bytes.length; i++) pos = writeBits(out, pos, bytes[i], 8);
  pos = Math.min(pos + 4, length * 8); // terminator: at most 4 zero bits
  const pad = (pos + 7) >>> 3; // pad to byte boundary
  for (let i = pad; i < length; i++) out[i] = (i - pad) % 2 === 0 ? 0xec : 0x11;
  return out;
}

interface Block {
  data: Uint8Array;
  ec: Uint8Array;
}

/** Splits the data codewords into blocks and computes the EC codewords per block. */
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

/** Interleaves data and EC codewords of the blocks into the symbol order. */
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
  /** 1 = dark */
  modules: Uint8Array;
  /** 1 = function module (not masked, carries no data) */
  func: Uint8Array;
}

function setModule(m: Matrix, x: number, y: number, dark: boolean): void {
  const i = y * m.size + x;
  m.modules[i] = dark ? 1 : 0;
  m.func[i] = 1;
}

/**
 * Finder pattern (7×7) with separator (8×8) in the block starting at (x0, y0).
 * flipX/flipY put the separator on the side facing the symbol center.
 */
function drawFinder(m: Matrix, x0: number, y0: number, flipX: boolean, flipY: boolean): void {
  for (let dy = 0; dy < 8; dy++) {
    for (let dx = 0; dx < 8; dx++) {
      const fx = flipX ? 7 - dx : dx;
      const fy = flipY ? 7 - dy : dy;
      const ring = Math.max(Math.abs(fx - 3), Math.abs(fy - 3)); // 3 = outer ring, 4 = separator
      setModule(m, x0 + dx, y0 + dy, ring === 3 || ring < 2);
    }
  }
}

/** Alignment pattern (5×5) centered at (cx, cy). */
function drawAlignment(m: Matrix, cx: number, cy: number): void {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      setModule(m, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
}

/** Alignment pattern centers (ascending): first 6, last size − 7, equal spacing in between. */
function alignCenters(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((4 * version + 4) / (2 * count - 2)) * 2;
  const first = 4 * version + 10 - (count - 2) * step; // smallest center after 6
  const centers = [6];
  for (let i = 0; i < count - 1; i++) centers.push(first + i * step);
  return centers;
}

/** Cells of the 15 format bits per copy (top left, top right/bottom left), in bit order 0..14. */
function formatCells(size: number): [number, number][][] {
  const first: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  const second: [number, number][] = [];
  for (let i = 0; i < 8; i++) second.push([size - 1 - i, 8]);
  for (let i = 8; i < 15; i++) second.push([8, size - 15 + i]);
  return [first, second];
}

/** Cells of the 18 version bits per copy (top right, bottom left), in bit order 0..17. */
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

/** Draws the function patterns and reserves the areas for format and version info. */
function drawFunctionPatterns(m: Matrix, version: number): void {
  const { size } = m;
  drawFinder(m, 0, 0, false, false);
  drawFinder(m, size - 8, 0, true, false);
  drawFinder(m, 0, size - 8, false, true);
  // timing pattern: row 6 and column 6 between the finder patterns
  for (let i = 8; i < size - 8; i++) {
    setModule(m, i, 6, i % 2 === 0);
    setModule(m, 6, i, i % 2 === 0);
  }
  // alignment patterns – the three in the finder pattern corners are omitted
  const centers = alignCenters(version);
  const last = centers.length - 1;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      drawAlignment(m, centers[i], centers[j]);
    }
  }
  setModule(m, 8, size - 8, true); // dark module
  for (const copy of formatCells(size)) for (const [x, y] of copy) setModule(m, x, y, false);
  if (version >= 7) for (const copy of versionCells(size)) for (const [x, y] of copy) setModule(m, x, y, false);
}

/** Places the codewords in a zigzag: two columns wide, from bottom right to top left. */
function placeData(m: Matrix, codewords: Uint8Array): void {
  const { size, modules, func } = m;
  let bit = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // column 6 is the timing pattern
    for (let i = 0; i < size; i++) {
      const y = upward ? size - 1 - i : i;
      for (let x = right; x >= right - 1; x--) {
        const idx = y * size + x;
        if (func[idx] || bit >= codewords.length * 8) continue; // remainder bits stay light
        modules[idx] = (codewords[bit >>> 3] >>> (7 - (bit & 7))) & 1;
        bit++;
      }
    }
    upward = !upward;
  }
}

// ---------------------------------------------------------------- Format and version info (BCH)

/** 15 format bits: 5 data bits (level + mask) with BCH(15,5) check bits, XOR mask 0x5412. */
function formatBits(mask: number): number {
  const data = (LEVEL_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** 18 version bits: 6 data bits with BCH(18,6) check bits. */
function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

/** Writes format and version info into the reserved areas. */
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

// ---------------------------------------------------------------- Masks

/** Mask bit for module (x, y): 1 = module is inverted. */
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

/** Applies the mask to all data modules (twice = undo). */
function applyMask(m: Matrix, mask: number): void {
  const { size, modules, func } = m;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (!func[i]) modules[i] ^= maskBit(mask, x, y);
    }
  }
}

/** N1 + N3 for a row or column. */
function linePenalty(line: Uint8Array): number {
  let score = 0;
  let run = 1;
  for (let i = 1; i < line.length; i++) {
    if (line[i] === line[i - 1]) {
      run++;
      if (run === 5) score += 3; // N1: 3 + (length − 5) per run from 5
      else if (run > 5) score++;
    } else {
      run = 1;
    }
  }
  // N3: 1:1:3:1:1 with 4 light modules before or after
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

/** Penalty points per ISO 18004 (N1–N4) – lower is better. */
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
  // N2: 2×2 blocks of the same color
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const i = y * size + x;
      const v = modules[i];
      if (v === modules[i + 1] && v === modules[i + size] && v === modules[i + size + 1]) score += 3;
    }
  }
  // N4: share of dark modules – 50 ± 5 % is free, every further started 5 % costs 10 points
  let dark = 0;
  for (let i = 0; i < modules.length; i++) dark += modules[i];
  const total = modules.length;
  return score + Math.max(0, Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
}

// ---------------------------------------------------------------- API

/**
 * Encodes `text` as a QR code (byte mode, UTF-8, error correction M, smallest fitting version 1–20).
 * Throws for empty text or if it does not fit into version 20 (666 bytes).
 */
export function encodeQr(text: string): QrCode {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length === 0) throw new Error('QR: empty text');
  const version = pickVersion(bytes.length);
  const codewords = interleave(splitBlocks(encodeData(bytes, version, dataLength(version)), version));

  const size = 17 + 4 * version;
  const m: Matrix = { size, modules: new Uint8Array(size * size), func: new Uint8Array(size * size) };
  drawFunctionPatterns(m, version);
  placeData(m, codewords);

  // pick the best mask (format and version info are still empty at that point)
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
