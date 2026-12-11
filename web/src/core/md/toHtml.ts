/**
 * Markdown → simple rendered HTML (for `text/html` in the clipboard).
 * Uses the same block and inline parser as the editor, so that the output matches
 * what the editor displays. Counterpart to `html.ts` (HTML → Markdown).
 */
import { calloutPrefixLen, isListType, parseBlocks, parseImageLine, quotePrefixLen, type Block } from './blocks';
import { BOLD, CODE, HIGHLIGHT, ITALIC, LINK, MARK, STRIKE, UNDER, WIKI, parseInline, safeUrl } from './inline';
import { parseTable, type Align } from './table';
import { parseImageAlt } from './image';

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

export function escHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ESC[c]);
}

/** Nesting order (outside → inside) */
const TAGS: [number, string][] = [
  [BOLD, 'strong'], [ITALIC, 'em'], [UNDER, 'u'], [STRIKE, 'del'], [HIGHLIGHT, 'mark'], [CODE, 'code'], [LINK, 'a'], [WIKI, 'a'],
];

function closeTag(f: number): string {
  return f === LINK || f === WIKI ? '</a>' : `</${TAGS.find((t) => t[0] === f)![1]}>`;
}

/** Inline Markdown of a line → HTML */
export function inlineToHtml(s: string): string {
  const spans = parseInline(s);
  let out = '';
  const open: number[] = [];
  let href = '';
  let img = false;
  for (const sp of spans) {
    const f = sp.flags & ~MARK;
    if (sp.flags & MARK) {
      // "![" starts an image (the parser puts the link span over "![")
      if ((f & LINK) && s.charCodeAt(sp.start) === 33) img = true;
      continue;
    }
    let want = f;
    if (img) want &= ~LINK;
    if (!(f & LINK)) img = false;
    while (open.length && !(want & open[open.length - 1])) out += closeTag(open.pop()!);
    if ((want & LINK) && open[open.length - 1] === LINK && sp.href !== href) {
      out += '</a>';
      open.pop();
    }
    for (let i = 0; i < TAGS.length; i++) {
      const flag = TAGS[i][0];
      if (!(want & flag) || open.includes(flag)) continue;
      if (flag === LINK) {
        const u = safeUrl(sp.href ?? '');
        if (!u) continue;
        href = sp.href ?? '';
        out += `<a href="${escHtml(u)}">`;
      } else if (flag === WIKI) out += `<a data-wiki="${escHtml(sp.href ?? '')}">`;
      else out += `<${TAGS[i][1]}>`;
      open.push(flag);
    }
    const t = s.slice(sp.start, sp.end);
    if (img) {
      const u = safeUrl(sp.href ?? '');
      if (u) out += `<img src="${escHtml(u)}" alt="${escHtml(parseImageAlt(t).alt)}">`;
      else if (t) out += escHtml(t);
    } else out += escHtml(t);
  }
  while (open.length) out += closeTag(open.pop()!);
  return out;
}

function listItemHtml(b: Block, line: string): string {
  const inner = inlineToHtml(line.slice(b.prefix));
  if (b.type !== 'task') return inner;
  return `<input type="checkbox" disabled${b.checked ? ' checked' : ''}>${inner ? ' ' + inner : ''}`;
}

/** Contiguous list blocks (with nesting) → <ul>/<ol> */
function listHtml(blocks: Block[], lines: string[], from: number): { html: string; next: number } {
  let i = from;
  let out = '';
  const types: string[] = [];
  let liOpen = false;
  let base = -1;
  while (i < blocks.length && isListType(blocks[i].type)) {
    const b = blocks[i++];
    const t = b.type === 'ordered' ? 'ol' : 'ul';
    // relative depth; no deeper than one level below the current list (otherwise <ul><ul> would result)
    if (base < 0) base = b.level;
    const level = Math.max(0, Math.min(b.level - base, types.length));
    while (types.length > level + 1) {
      if (liOpen) { out += '</li>'; liOpen = false; }
      out += `</${types.pop()}>`;
      liOpen = true; // the <li> of the parent list stays open
    }
    if (types.length === level + 1 && types[types.length - 1] !== t) {
      if (liOpen) { out += '</li>'; liOpen = false; }
      out += `</${types.pop()}>`;
      liOpen = types.length > 0;
    }
    while (types.length < level + 1) {
      const start = t === 'ol' ? parseInt(b.info, 10) : 1;
      out += `<${t}${t === 'ol' && start > 1 ? ` start="${start}"` : ''}>`;
      types.push(t);
      liOpen = false;
    }
    if (liOpen) out += '</li>';
    out += '<li>' + listItemHtml(b, lines[b.start]);
    liOpen = true;
  }
  while (types.length) {
    if (liOpen) { out += '</li>'; liOpen = false; }
    out += `</${types.pop()}>`;
    liOpen = types.length > 0;
  }
  return { html: out, next: i };
}

function cellHtml(text: string, tag: 'th' | 'td', a: Align): string {
  return `<${tag}${a ? ` align="${a}"` : ''}>${inlineToHtml(text)}</${tag}>`;
}

function tableHtml(lines: string[]): string {
  const t = parseTable(lines);
  let out = '<table><thead><tr>';
  for (let c = 0; c < t.header.length; c++) out += cellHtml(t.header[c], 'th', t.align[c]);
  out += '</tr></thead>';
  if (t.rows.length) {
    out += '<tbody>';
    for (const row of t.rows) {
      out += '<tr>';
      for (let c = 0; c < t.header.length; c++) out += cellHtml(row[c] ?? '', 'td', t.align[c]);
      out += '</tr>';
    }
    out += '</tbody>';
  }
  return out + '</table>';
}

function blockHtml(b: Block, lines: string[]): string {
  const s = lines[b.start];
  switch (b.type) {
    case 'blank': return '';
    case 'para': return `<p>${inlineToHtml(s)}</p>`;
    case 'heading': {
      const lvl = Math.min(6, b.level);
      return `<h${lvl}>${inlineToHtml(s.slice(b.prefix))}</h${lvl}>`;
    }
    case 'quote':
    case 'callout': {
      const parts: string[] = [];
      for (let i = 0; i < b.count; i++) {
        const l = lines[b.start + i];
        const isC = i === 0 && b.type === 'callout';
        const body = inlineToHtml(l.slice(isC ? calloutPrefixLen(l) : quotePrefixLen(l)));
        parts.push(isC ? `<strong>${escHtml(b.info.toUpperCase())}</strong>${body ? ' ' + body : ''}` : body);
      }
      return `<blockquote><p>${parts.join('<br>')}</p></blockquote>`;
    }
    case 'code': {
      const from = b.start + 1;
      const to = b.start + b.count - (b.closed ? 1 : 0);
      const lang = b.info.replace(/[^\w+#-]/g, '');
      const body = lines.slice(from, to).map(escHtml).join('\n');
      return `<pre><code${lang ? ` class="language-${escHtml(lang)}"` : ''}>${body}</code></pre>`;
    }
    case 'hr': return '<hr>';
    case 'image': {
      const img = parseImageLine(s);
      const u = img ? safeUrl(img[1]) : null;
      const o = parseImageAlt(img ? img[0] : '');
      if (!img || !u) return `<p>${img ? escHtml(o.alt) : inlineToHtml(s)}</p>`;
      const style = o.align !== 'left' ? ` style="text-align:${o.align}"` : '';
      const extra = (o.align !== 'left' ? ` data-align="${o.align}"` : '') + (o.width > 0 ? ` width="${o.width}" data-width="${o.width}"` : '');
      return `<p${style}><img src="${escHtml(u)}" alt="${escHtml(o.alt)}"${extra}></p>`;
    }
    case 'table': return tableHtml(lines.slice(b.start, b.start + b.count));
    default: return `<p>${inlineToHtml(s)}</p>`;
  }
}

/** Markdown text → simple HTML */
export function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const blocks = parseBlocks(lines);
  const out: string[] = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (isListType(b.type)) {
      const r = listHtml(blocks, lines, i);
      out.push(r.html);
      i = r.next;
      continue;
    }
    const h = blockHtml(b, lines);
    if (h) out.push(h);
    i++;
  }
  return out.join('\n');
}
