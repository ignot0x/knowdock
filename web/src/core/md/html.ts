/**
 * HTML → Markdown for pasting from web pages/Office: headings, paragraphs, lists (nested,
 * tasks), links, bold/italic/strikethrough, code, code blocks, quotes, images, tables, HR.
 *
 * Two frontends, one pure conversion:
 *  - `domToMarkdown` (browser): DOMParser → tree; robust against broken HTML from Office/web.
 *  - `htmlToMarkdown` (without DOM, testable anywhere): small own parser → the same tree.
 */
import { isTableDelim, startsBlock } from './blocks';
import { safeUrl } from './inline';
import { formatImageAlt } from './image';
import { escapeCell, serializeTable, type Align } from './table';

export interface HNode {
  tag: string; // '#text' for text
  attrs: Record<string, string>;
  children: HNode[];
  text: string;
}

const VOID = new Set(['br', 'img', 'hr', 'input', 'meta', 'link', 'col', 'source', 'wbr', 'area', 'base', 'embed', 'param', 'track']);
const SKIP = new Set(['script', 'style', 'head', 'title', 'template', 'noscript', 'svg', 'math', 'iframe', 'object', 'canvas', 'video', 'audio',
  'button', 'select', 'textarea', 'map', 'dialog']);
/** implicitly close open <p>/<li>/… */
const AUTO_CLOSE: Record<string, string[]> = {
  p: ['p'], li: ['li', 'p'], dt: ['dt', 'dd', 'p'], dd: ['dt', 'dd', 'p'], tr: ['tr', 'td', 'th'], td: ['td', 'th'], th: ['td', 'th'],
  h1: ['p'], h2: ['p'], h3: ['p'], h4: ['p'], h5: ['p'], h6: ['p'], ul: ['p'], ol: ['p'], table: ['p'], pre: ['p'], blockquote: ['p'], div: ['p'], hr: ['p'],
};
const SCOPE = new Set(['ul', 'ol', 'table', 'tbody', 'thead', 'blockquote', 'div', 'body', 'td', 'th']);

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '', ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»', bdquo: '„', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', euro: '€', copy: '©', reg: '®', trade: '™', times: '×', middot: '·', bull: '•', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!(n > 0 && n <= 0x10ffff) || (n >= 0xd800 && n <= 0xdfff)) return m;
      return n === 160 ? ' ' : String.fromCodePoint(n);
    }
    return ENT[e] ?? ENT[e.toLowerCase()] ?? m;
  });
}

function el(tag: string, attrs: Record<string, string> = {}): HNode {
  return { tag, attrs, children: [], text: '' };
}

// ------------------------------------------------------------------ Parser (without DOM)

const RE_TAG = /<(\/?)([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/y;
const RE_ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
/** a tag may be this long so that a single "<" in the text does not trigger guessing */
const MAX_TAG = 65536;

export function parseHtml(html: string): HNode {
  const root = el('#root');
  const stack: HNode[] = [root];
  const top = () => stack[stack.length - 1];
  let i = 0;
  const n = html.length;
  let skipUntil = '';
  while (i < n) {
    const lt = html.indexOf('<', i);
    const textEnd = lt < 0 ? n : lt;
    if (textEnd > i && !skipUntil) {
      top().children.push({ tag: '#text', attrs: {}, children: [], text: decodeEntities(html.slice(i, textEnd)) });
    }
    if (lt < 0) break;
    i = lt;
    if (html.startsWith('<!--', i)) {
      const e = html.indexOf('-->', i + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (html[i + 1] === '!' || html[i + 1] === '?') {
      const e = html.indexOf('>', i);
      i = e < 0 ? n : e + 1;
      continue;
    }
    const gt = html.indexOf('>', i);
    if (gt < 0 || gt - i > MAX_TAG) {
      if (!skipUntil) top().children.push({ tag: '#text', attrs: {}, children: [], text: '<' });
      i++;
      continue;
    }
    RE_TAG.lastIndex = i;
    const m = RE_TAG.exec(html);
    if (!m) {
      if (!skipUntil) top().children.push({ tag: '#text', attrs: {}, children: [], text: '<' });
      i++;
      continue;
    }
    i = RE_TAG.lastIndex;
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (skipUntil) {
      if (closing && tag === skipUntil) skipUntil = '';
      continue;
    }
    if (closing) {
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].tag === tag) { stack.length = k; break; }
        if (SCOPE.has(stack[k].tag) && tag !== stack[k].tag) break;
      }
      continue;
    }
    if (SKIP.has(tag)) {
      if (!m[4]) skipUntil = tag;
      continue;
    }
    const attrs: Record<string, string> = {};
    RE_ATTR.lastIndex = 0;
    let a: RegExpExecArray | null;
    while ((a = RE_ATTR.exec(m[3]))) attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
    const closes = AUTO_CLOSE[tag];
    if (closes) {
      for (let k = stack.length - 1; k > 0; k--) {
        const t = stack[k].tag;
        if (closes.includes(t)) { stack.length = k; break; }
        if (SCOPE.has(t)) break;
      }
    }
    const node = el(tag, attrs);
    top().children.push(node);
    if (!VOID.has(tag) && !m[4]) stack.push(node);
  }
  return root;
}

// ------------------------------------------------------------------ Parser (DOMParser)

function domNode(n: Node, parent: HNode): void {
  if (n.nodeType === 3) {
    parent.children.push({ tag: '#text', attrs: {}, children: [], text: n.nodeValue ?? '' });
    return;
  }
  if (n.nodeType !== 1) return;
  const e = n as Element;
  const tag = e.localName;
  if (SKIP.has(tag)) return;
  const node = el(tag);
  const at = e.attributes;
  for (let i = 0; i < at.length; i++) node.attrs[at[i].name.toLowerCase()] = at[i].value;
  parent.children.push(node);
  if (VOID.has(tag)) return;
  for (let c = e.firstChild; c; c = c.nextSibling) domNode(c, node);
}

// ------------------------------------------------------------------ Conversion

const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'nav', 'figure', 'figcaption', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'table', 'pre', 'blockquote', 'hr', 'dl', 'dt', 'dd', 'body', 'html', '#root', 'tr', 'tbody', 'thead', 'tfoot', 'address', 'details', 'summary']);
const INLINE = new Set(['span', 'font', 'u', 'mark', 'small', 'sup', 'sub', 'abbr', 'label', 'time', 'q', 'ins', 'var', 'dfn', 'bdi', 'bdo', 'ruby', 'rt', 'rp',
  'data', 'center', 'nobr', 'big', 'strike']);

interface Ctx {
  pre: boolean;
  inTable: boolean;
  inLink: boolean;
}
const CTX: Ctx = { pre: false, inTable: false, inLink: false };
const CTX_TABLE: Ctx = { pre: false, inTable: true, inLink: false };

function styleOf(n: HNode): string {
  return (n.attrs.style || '').toLowerCase();
}

/**
 * Escape Markdown special characters in the text – only what the inline parser reads as markup.
 * `_` stays within words (snake_case).
 */
function escText(s: string): string {
  return s
    .replace(/([*`\\])/g, '\\$1')
    .replace(/~~/g, '\\~\\~')
    .replace(/<(\/?u)>/g, '\\<$1>')
    .replace(/\](?=\()/g, '\\]')
    .replace(/\[(?=\[)/g, '\\[')
    .replace(/(^|[^\p{L}\p{N}])_+/gu, (m, p: string) => p + '\\_'.repeat(m.length - p.length));
}

function encodeUrl(u: string): string {
  return u.replace(/ /g, '%20').replace(/\)/g, '%29');
}

function wrapMark(inner: string, mark: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
  if (!m[2]) return inner;
  return m[1] + mark + m[2] + mark + m[3];
}

/** like wrapMark(), but with different opening/closing part (e.g. `<u>` … `</u>`) */
function wrapTag(inner: string, tag: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
  if (!m[2]) return inner;
  return m[1] + `<${tag}>` + m[2] + `</${tag}>` + m[3];
}

/** Inline content of a node as Markdown (one line) */
function inline(n: HNode, c: Ctx): string {
  let out = '';
  for (const ch of n.children) out += inlineNode(ch, c);
  return out;
}

function inlineNode(n: HNode, c: Ctx): string {
  if (n.tag === '#text') return c.pre ? n.text : escText(n.text.replace(/[\s\u00a0]+/g, ' '));
  const st = styleOf(n);
  switch (n.tag) {
    case 'br': return c.inTable ? ' ' : '\n';
    case 'strong': case 'b': {
      const inner = inline(n, c);
      return /font-weight:\s*(normal|400)\b/.test(st) ? inner : wrapMark(inner, '**');
    }
    case 'em': case 'i': case 'cite': {
      const inner = inline(n, c);
      return /font-style:\s*normal\b/.test(st) ? inner : wrapMark(inner, '*');
    }
    case 's': case 'del': case 'strike': {
      const inner = inline(n, c);
      return /text-decoration[^;]*\bnone\b/.test(st) ? inner : wrapMark(inner, '~~');
    }
    case 'u': {
      const inner = inline(n, c);
      return /text-decoration[^;]*\bnone\b/.test(st) ? inner : wrapTag(inner, 'u');
    }
    case 'mark': {
      const inner = inline(n, c);
      return wrapMark(inner, '==');
    }
    case 'code': case 'kbd': case 'samp': case 'tt': {
      const t = textOf(n).replace(/\s+/g, ' ');
      if (!t) return '';
      const fence = t.includes('`') ? '`` ' : '`';
      return fence + t + (fence.length > 1 ? ' ``' : '`');
    }
    case 'a': {
      const wiki = n.attrs['data-wiki'];
      if (wiki) {
        const target = wiki.replace(/[[\]]/g, '').trim();
        const t = inline(n, { ...c, inLink: true }).trim();
        if (!target) return t;
        return t && t !== target ? `[[${target}|${t.replace(/[[\]]/g, '')}]]` : `[[${target}]]`;
      }
      const href = safeUrl(n.attrs.href || '');
      const t = inline(n, { ...c, inLink: true }).trim();
      if (!href || href.startsWith('#') || c.inLink) return t;
      if (!t) return '';
      if (/^!\[[^\]]*\]\([^)]*\)$/.test(t)) return t; // image link: the editor cannot display it
      if (t === href) return href;
      return `[${t.replace(/[[\]]/g, '\\$&')}](${encodeUrl(href)})`;
    }
    case 'img': {
      const src = safeUrl(n.attrs.src || '');
      if (!src) return '';
      const align = (n.attrs['data-align'] || '').toLowerCase();
      // width only from our own HTML (data-width) – foreign pages often set width attributes
      const width = /^\d{1,5}$/.test(n.attrs['data-width'] || '') ? parseInt(n.attrs['data-width'], 10) : 0;
      const alt = formatImageAlt({
        alt: (n.attrs.alt || '').replace(/[[\]|]/g, ''),
        align: align === 'center' || align === 'right' ? align : 'left',
        width,
      });
      return `![${alt}](${encodeUrl(src)})`;
    }
    case 'input':
      return '';
  }
  if (INLINE.has(n.tag)) {
    let inner = inline(n, c);
    if (/font-weight:\s*(bold|bolder|[6-9]00)\b/.test(st)) inner = wrapMark(inner, '**');
    if (/font-style:\s*(italic|oblique)/.test(st)) inner = wrapMark(inner, '*');
    if (/text-decoration[^;]*line-through/.test(st)) inner = wrapMark(inner, '~~');
    if (/text-decoration[^;]*underline/.test(st)) inner = wrapTag(inner, 'u');
    if (/background-color:\s*(?:#(?!fff(?:fff)?\b)|rgb\(\s*(?!255\s*,\s*255\s*,\s*255))[^;]*/.test(st)) inner = wrapMark(inner, '==');
    return inner;
  }
  // block elements within inline context (e.g. <div> in <td>)
  return inline(n, c) + (BLOCK.has(n.tag) && !c.inTable ? '\n' : '');
}

function textOf(n: HNode): string {
  if (n.tag === '#text') return n.text;
  if (n.tag === 'br') return '\n';
  let s = '';
  for (const ch of n.children) s += textOf(ch);
  return s;
}

function hasBlockChild(n: HNode): boolean {
  for (const ch of n.children) if (ch.tag !== '#text' && (BLOCK.has(ch.tag) || hasBlockChild(ch))) return true;
  return false;
}

function find(n: HNode, tag: string): HNode | null {
  for (const ch of n.children) {
    if (ch.tag === tag) return ch;
    const f = find(ch, tag);
    if (f) return f;
  }
  return null;
}

/** like find(), but does not descend into nested lists (checkbox of the own item) */
function findOwn(n: HNode, tag: string): HNode | null {
  for (const ch of n.children) {
    if (ch.tag === tag) return ch;
    if (ch.tag === 'ul' || ch.tag === 'ol') continue;
    const f = findOwn(ch, tag);
    if (f) return f;
  }
  return null;
}

function pushBlock(out: string[], lines: string[]): void {
  if (out.length && out[out.length - 1] !== '') out.push('');
  for (const l of lines) out.push(l);
}

/** Block conversion: empty strings separate paragraphs */
function blocks(n: HNode, out: string[]): void {
  let para = '';
  const flush = () => {
    const raw = para.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim());
    para = '';
    while (raw.length && !raw[0]) raw.shift();
    while (raw.length && !raw[raw.length - 1]) raw.pop();
    for (let i = 0; i < raw.length; i++) {
      const l = raw[i];
      if (startsBlock(l)) {
        // escape block markers at the start of a line
        const k = l.search(/\S/);
        raw[i] = l.slice(0, k) + '\\' + l.slice(k);
      } else if (l.indexOf('|') >= 0 && i + 1 < raw.length && isTableDelim(raw[i + 1])) {
        // otherwise the two lines would be read as a table
        raw.splice(i + 1, 0, '');
        i++;
      }
    }
    if (raw.length) pushBlock(out, raw);
  };
  for (const ch of n.children) {
    if (ch.tag !== '#text' && !BLOCK.has(ch.tag) && hasBlockChild(ch)) {
      // e.g. Google Docs: <b style="font-weight:normal"><p>…</p></b> → treat as container
      flush();
      blocks(ch, out);
      continue;
    }
    if (ch.tag === '#text' || !BLOCK.has(ch.tag)) {
      if (ch.tag === '#text' && !para && !ch.text.trim()) continue;
      para += inlineNode(ch, CTX);
      continue;
    }
    flush();
    blockNode(ch, out);
  }
  flush();
}

function blockNode(n: HNode, out: string[]): void {
  switch (n.tag) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const t = inline(n, CTX).replace(/\s+/g, ' ').trim();
      if (t) pushBlock(out, ['#'.repeat(Math.min(4, +n.tag[1])) + ' ' + t]);
      return;
    }
    case 'hr': pushBlock(out, ['---']); return;
    case 'pre': {
      const code = find(n, 'code');
      const cls = (code?.attrs.class || n.attrs.class || '') + ' ' + (n.attrs['data-lang'] || '');
      const lang = (/(?:language|lang)-([\w+#-]+)/.exec(cls)?.[1] ?? n.attrs['data-lang'] ?? '').replace(/[^\w+#-]/g, '');
      const text = textOf(n).replace(/\n+$/, '');
      if (!text) return;
      let fence = '```';
      if (/^\s*`{3,}/m.test(text)) fence = /^\s*~{3,}/m.test(text) ? '``````' : '~~~';
      pushBlock(out, [fence + lang, ...text.split('\n'), fence]);
      return;
    }
    case 'blockquote': {
      const inner: string[] = [];
      blocks(n, inner);
      while (inner.length && inner[0] === '') inner.shift();
      if (inner.length) pushBlock(out, inner.map((l) => (l ? '> ' + l : '>')));
      return;
    }
    case 'ul': case 'ol': {
      const lines: string[] = [];
      list(n, lines, 0);
      if (lines.length) pushBlock(out, lines);
      return;
    }
    case 'table': {
      const t = table(n);
      if (t.length) pushBlock(out, t);
      return;
    }
    case 'li': {
      const lines: string[] = [];
      listItem(n, lines, 0, '- ');
      pushBlock(out, lines);
      return;
    }
    case 'dt': {
      const t = inline(n, CTX).trim();
      if (t) pushBlock(out, ['**' + t + '**']);
      return;
    }
    default:
      blocks(n, out);
  }
}

function list(n: HNode, out: string[], level: number): void {
  const ordered = n.tag === 'ol';
  let num = parseInt(n.attrs.start || '1', 10) || 1;
  for (const ch of n.children) {
    if (ch.tag === 'li') {
      listItem(ch, out, level, ordered ? `${num++}. ` : '- ');
    } else if (ch.tag === 'ul' || ch.tag === 'ol') {
      list(ch, out, level + 1);
    }
  }
}

function listItem(li: HNode, out: string[], level: number, marker: string): void {
  const ind = '\t'.repeat(level);
  let text = '';
  const nested: HNode[] = [];
  const cb = findOwn(li, 'input');
  const task = cb && (cb.attrs.type || '').toLowerCase() === 'checkbox' ? ('checked' in cb.attrs ? '[x] ' : '[ ] ') : '';
  for (const ch of li.children) {
    if (ch.tag === 'ul' || ch.tag === 'ol') nested.push(ch);
    else if (ch.tag === 'p' || ch.tag === 'div') text += ' ' + inline(ch, CTX);
    else text += inlineNode(ch, CTX);
  }
  const t = text.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
  out.push(ind + marker + task + t);
  for (const l of nested) list(l, out, level + 1);
}

function table(n: HNode): string[] {
  const rows: string[][] = [];
  const align: Align[] = [];
  const walk = (x: HNode) => {
    for (const ch of x.children) {
      if (ch.tag === 'tr') {
        const cells: string[] = [];
        for (const td of ch.children) {
          if (td.tag !== 'td' && td.tag !== 'th') continue;
          const a = td.attrs.align || /text-align:\s*(left|center|right)/.exec(styleOf(td))?.[1] || '';
          if (align[cells.length] === undefined) align[cells.length] = a === 'left' || a === 'center' || a === 'right' ? a : null;
          cells.push(escapeCell(inline(td, CTX_TABLE).replace(/\s+/g, ' ').trim()));
          const span = parseInt(td.attrs.colspan || '1', 10);
          for (let k = 1; k < span && k < 20; k++) cells.push('');
        }
        rows.push(cells);
      } else if (ch.tag === 'thead' || ch.tag === 'tbody' || ch.tag === 'tfoot') walk(ch);
    }
  };
  walk(n);
  if (!rows.length) return [];
  const cols = Math.max(...rows.map((r) => r.length));
  if (!cols) return [];
  const pad = (r: string[]) => { while (r.length < cols) r.push(''); return r; };
  const header = pad(rows[0]);
  const body = rows.slice(1).map(pad);
  while (align.length < cols) align.push(null);
  return serializeTable({ header, align: align.slice(0, cols), rows: body });
}

// ------------------------------------------------------------------ API

const SEMANTIC = /<(h[1-6]|ul|ol|li|table|a\s|strong|b[\s>]|em|i[\s>]|blockquote|pre|img|code|del|s[\s>]|hr|mark|u[\s>])/i;

/** Is the HTML conversion worth it? (e.g. code editors only deliver styled divs) */
export function htmlIsSemantic(html: string): boolean {
  return SEMANTIC.test(html) || /font-weight:\s*(bold|bolder|[6-9]00)\b|font-style:\s*(italic|oblique)/i.test(html);
}

/**
 * Does the HTML contain real text (not only tags/attributes)? Rough check without DOM.
 * Helps when pasting to decide whether an accompanying image is only a preview of the text
 * (Office additionally puts an image of the selection into the clipboard).
 */
export function htmlHasText(html: string): boolean {
  const s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|svg|template)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:nbsp|#160|#xa0);/gi, ' ')
    .replace(/&[a-z]+;|&#\d+;|&#x[0-9a-f]+;/gi, 'x');
  return /\S/.test(s);
}

function convert(root: HNode): string {
  const out: string[] = [];
  blocks(root, out);
  while (out.length && out[out.length - 1] === '') out.pop();
  while (out.length && out[0] === '') out.shift();
  return out.join('\n');
}

/** Pure variant (own parser) – without DOM, testable anywhere. */
export function htmlToMarkdown(html: string): string {
  return convert(parseHtml(html));
}

/** Browser variant: DOMParser builds the tree (robust against broken HTML), conversion as above. */
export function domToMarkdown(html: string): string {
  if (typeof DOMParser === 'undefined') return htmlToMarkdown(html);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const root = el('#root');
  for (let c = doc.body.firstChild; c; c = c.nextSibling) domNode(c, root);
  return convert(root);
}

/** data: URI of an image → file (for the upload). null on invalid format. */
export function dataUrlToFile(dataUrl: string, name: string): File | null {
  const m = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!m) return null;
  try {
    const bin = atob(m[2].replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const ext = m[1] === 'image/jpeg' ? 'jpg' : m[1] === 'image/svg+xml' ? 'svg' : m[1].slice(6);
    return new File([bytes], `${name}.${ext}`, { type: m[1] });
  } catch {
    return null;
  }
}
