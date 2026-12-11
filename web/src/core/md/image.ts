/**
 * Image options in the alt text (Obsidian-like): `![alt|center|400](url)`.
 *
 * The alt text is split at `|`; trailing parts that are an alignment (`left`, `center`, `right`)
 * or a width (`400` or `400x300` – only the width is used) are options, the rest is the alt text.
 * Without an alignment the image is left-aligned (as before).
 */
export type ImageAlign = 'left' | 'center' | 'right';

export interface ImageOpts {
  /** alt text without options */
  alt: string;
  align: ImageAlign;
  /** display width in px, 0 = natural size */
  width: number;
}

const RE_ALIGN = /^(left|center|centre|right)$/i;
const RE_SIZE = /^(\d{1,5})(?:x\d{1,5})?$/;

/** Splits the raw alt text (between `![` and `]`) into alt text + options */
export function parseImageAlt(raw: string): ImageOpts {
  const parts = raw.split('|');
  let align: ImageAlign = 'left';
  let width = 0;
  let alignSeen = false;
  let widthSeen = false;
  // options only at the end (and never the first part, which is the alt text)
  while (parts.length > 1) {
    const p = parts[parts.length - 1].trim();
    let m: RegExpExecArray | null;
    if (!alignSeen && RE_ALIGN.test(p)) {
      const a = p.toLowerCase();
      align = a === 'centre' ? 'center' : (a as ImageAlign);
      alignSeen = true;
    } else if (!widthSeen && (m = RE_SIZE.exec(p))) {
      width = parseInt(m[1], 10);
      widthSeen = true;
    } else break;
    parts.pop();
  }
  return { alt: parts.join('|').trim(), align, width };
}

/** Canonical alt text: `alt[|center|right][|width]` (left = no option) */
export function formatImageAlt(o: ImageOpts): string {
  let s = o.alt;
  if (o.align !== 'left') s += '|' + o.align;
  if (o.width > 0) s += '|' + Math.round(o.width);
  return s;
}

const RE_IMG_ALT = /^([ \t]*!\[)([^\]]*)(\])/;

/** Reads the options of an image line (`![alt|…](url)`); null if the line does not start with an image */
export function imageLineOpts(line: string): ImageOpts | null {
  const m = RE_IMG_ALT.exec(line);
  return m ? parseImageAlt(m[2]) : null;
}

/** Changes alignment and/or width of an image line; other text stays unchanged */
export function setImageOpts(line: string, patch: Partial<Pick<ImageOpts, 'align' | 'width'>>): string {
  const m = RE_IMG_ALT.exec(line);
  if (!m) return line;
  const o = parseImageAlt(m[2]);
  if (patch.align) o.align = patch.align;
  if (patch.width !== undefined) o.width = Math.max(0, patch.width);
  return m[1] + formatImageAlt(o) + m[3] + line.slice(m[0].length);
}
