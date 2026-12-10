/** 0xRRGGBBAA → Uint32 in Speicherreihenfolge R,G,B,A (little-endian), Alpha mit `alpha` multipliziert. */
export function packColor(c: number, alpha: number): number {
  const a = alpha >= 1 ? c & 255 : Math.round((c & 255) * alpha);
  return ((a << 24) | (((c >>> 8) & 255) << 16) | (((c >>> 16) & 255) << 8) | (c >>> 24)) >>> 0;
}

/** Relative Helligkeit (0..1, grob) einer 0xRRGGBBAA-Farbe. */
export function luma(c: number): number {
  return (0.2126 * (c >>> 24) + 0.7152 * ((c >>> 16) & 255) + 0.0722 * ((c >>> 8) & 255)) / 255;
}

const cssCache = new Map<number, string>();
/** 0xRRGGBBAA → CSS-String (gecacht). */
export function cssColor(c: number): string {
  let s = cssCache.get(c);
  if (s === undefined) {
    if (cssCache.size > 4096) cssCache.clear();
    s = '#' + (c >>> 0).toString(16).padStart(8, '0');
    cssCache.set(c, s);
  }
  return s;
}
