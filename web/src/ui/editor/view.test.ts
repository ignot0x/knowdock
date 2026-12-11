import { beforeAll, describe, expect, it } from 'vitest';
import type { FontSpec, ImageHandle, Page, Renderer, TextRun, WrappedLine } from '../../contracts';
import type { Input, Key } from '../input';
import type { UI } from '../ui';
import { dark, type Theme } from '../theme';
import { EditorView, type EditorHost } from './view';
import type { UIEvent } from '../ui';
import { Lightbox, fitRect } from '../lightbox';
import type { Menu } from '../menu';

/** Minimal renderer: fixed character width, real word wrapping */
const CW = 8;
const fake = {
  kind: 'canvas2d',
  fontMetrics: (f: FontSpec) => ({ ascent: f.size * 0.8, descent: f.size * 0.2, lineHeight: f.size }),
  measure: (s: string) => s.length * CW,
  caretPositions: (s: string) => {
    const a = new Float32Array(s.length + 1);
    for (let i = 0; i <= s.length; i++) a[i] = i * CW;
    return a;
  },
  wrap: (s: string, _f: FontSpec, maxW: number): WrappedLine[] => {
    const max = Math.max(1, Math.floor(maxW / CW));
    const out: WrappedLine[] = [];
    let start = 0;
    while (start < s.length) {
      let end = Math.min(s.length, start + max);
      if (end < s.length) {
        const sp = s.lastIndexOf(' ', end);
        if (sp > start) end = sp + 1;
      }
      out.push({ start, end, width: (end - start) * CW });
      start = end;
    }
    return out.length ? out : [{ start: 0, end: 0, width: 0 }];
  },
  wrapRuns: (s: string, _runs: TextRun[], maxW: number): WrappedLine[] => fake.wrap(s, _runs[0]?.font ?? ({ family: 'sans', size: 16, weight: 400 } as FontSpec), maxW),
  text: () => 0,
  fillRect: () => undefined,
  strokeRect: () => undefined,
  line: () => undefined,
  circle: () => undefined,
  image: () => undefined,
  pushClip: () => undefined,
  popClip: () => undefined,
  pushAlpha: () => undefined,
  popAlpha: () => undefined,
} as unknown as Renderer;

const uiStub = {
  hit: () => undefined,
  pushClip: () => undefined,
  popClip: () => undefined,
  isHover: () => false,
  isActive: () => false,
  pointerIn: () => false,
  pointerInside: false,
  touch: false,
  px: 0,
  py: 0,
} as unknown as UI;

const inputStub = {
  target: null as unknown,
  focused: true,
  focus(this: { target: unknown }, t: unknown) { this.target = t; },
  blur(this: { target: unknown }) { this.target = null; },
  sync: () => undefined,
} as unknown as Input;

function host(): EditorHost {
  return {
    r: fake,
    ui: uiStub,
    input: inputStub,
    store: {
      current: null,
      pages: new Map(),
      edit: () => undefined,
      flush: () => undefined,
      api: { backlinks: () => Promise.resolve([]) },
      children: () => [],
      treeVersion: 0,
    } as unknown as EditorHost['store'],
    theme: (): Theme => dark,
    themeId: () => 0,
    mobile: () => false,
    image: (): ImageHandle => ({ id: 0, ready: false, width: 0, height: 0, failed: false }),
    openMenu: () => undefined,
    closeMenu: () => undefined,
    openPage: () => undefined,
    openByTitle: () => undefined,
    toast: () => undefined,
    uploadImage: () => Promise.resolve(null),
    pickImages: () => Promise.resolve([]),
  };
}

function page(content: string): Page {
  return { id: 'p1', title: 'T', content } as Page;
}

function make(content: string): EditorView {
  const v = new EditorView(host());
  v.load(page(content), false);
  v.focus(false);
  v.draw(uiStub, dark, 0, 0, 1200, 800);
  return v;
}

const key = (k: string, opt: Partial<Key> = {}): Key => ({ key: k, code: k, shift: false, mod: false, alt: false, repeat: false, ...opt });

beforeAll(() => {
  // the editor uses window.setTimeout for hiding the scrollbar
  (globalThis as unknown as { window: unknown }).window = {
    setInterval: () => 0,
    clearInterval: () => undefined,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  };
});

describe('Editor: syntax is never visible', () => {
  it('shows no prefix and no delimiters in the block with the caret', () => {
    const v = make('# Title\n\n- **Item** with `code`\n\n> Quote\n\n```\ncode\n```');
    v.setSel({ anchor: { line: 2, col: 2 }, head: { line: 2, col: 2 } });
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    const visible = v.blocks
      .flatMap((b) => (b.lay as { boxes: { disp: string }[] } | null)?.boxes.map((x) => x.disp) ?? [])
      .filter((s) => s !== '');
    expect(visible).toEqual(['Title', 'Item with code', 'Quote', 'code']);
  });

  it('caret and selection never land in hidden syntax', () => {
    const v = make('a **b** c');
    // column 2 is inside the opening `**`
    v.setSel({ anchor: { line: 0, col: 2 }, head: { line: 0, col: 2 } });
    expect(v.sel.head.col).toBe(4);
    // column 6 is inside the closing `**`
    v.setSel({ anchor: { line: 0, col: 6 }, head: { line: 0, col: 6 } });
    expect(v.sel.head.col).toBe(7);
    // list prefix: caret lands after the marker
    const l = make('- Item');
    l.setSel({ anchor: { line: 0, col: 0 }, head: { line: 0, col: 0 } });
    expect(l.sel.head.col).toBe(2);
  });

  it('arrow keys move only over visible characters', () => {
    const v = make('a **b** c');
    v.setSel({ anchor: { line: 0, col: 1 }, head: { line: 0, col: 1 } });
    v.onKey(key('ArrowRight'));
    expect(v.sel.head.col).toBe(4);
    v.onKey(key('ArrowRight'));
    expect(v.sel.head.col).toBe(7);
    v.onKey(key('ArrowLeft'));
    expect(v.sel.head.col).toBe(4);
  });

  it('arrow up/down skips dividers and code fences', () => {
    // 0 top · 1 empty · 2 --- · 3 empty · 4 bottom · 5 empty · 6 ``` · 7 code · 8 ``` · 9 empty · 10 end
    const v = make('top\n\n---\n\nbottom\n\n```\ncode\n```\n\nend');
    v.setSel({ anchor: { line: 4, col: 0 }, head: { line: 4, col: 0 } });
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    v.onKey(key('ArrowUp'));
    expect(v.sel.head.line).toBe(3);
    v.onKey(key('ArrowUp')); // across the divider
    expect(v.sel.head.line).toBe(1);
    v.onKey(key('ArrowDown')); // back down across the divider
    expect(v.sel.head.line).toBe(3);
    v.setSel({ anchor: { line: 9, col: 0 }, head: { line: 9, col: 0 } });
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    v.onKey(key('ArrowUp')); // across the closing fence into the code
    expect(v.sel.head.line).toBe(7);
  });

  it('Backspace deletes a character together with its formatting', () => {
    const v = make('a **b** c');
    v.setSel({ anchor: { line: 0, col: 7 }, head: { line: 0, col: 7 } });
    v.onKey(key('Backspace'));
    expect(v.doc.text()).toBe('a  c');
  });

  it('Backspace at the start turns heading/list item/quote into a paragraph', () => {
    for (const [src, want] of [['# Title', 'Title'], ['- Item', 'Item'], ['> Quote', 'Quote'], ['1. Item', 'Item']] as const) {
      const v = make(src);
      v.setSel({ anchor: { line: 0, col: 0 }, head: { line: 0, col: 0 } });
      v.onKey(key('Backspace'));
      expect(v.doc.text()).toBe(want);
    }
  });

  it('Enter in an empty list item ends the list', () => {
    const v = make('- ');
    v.setSel({ anchor: { line: 0, col: 2 }, head: { line: 0, col: 2 } });
    v.onKey(key('Enter'));
    expect(v.doc.text()).toBe('');
  });

  it('copy yields valid Markdown', () => {
    const v = make('a **bold** c');
    v.setSel({ anchor: { line: 0, col: 4 }, head: { line: 0, col: 8 } });
    expect(v.copyText()).toBe('**bold**'); // whole span → markup is kept
    v.setSel({ anchor: { line: 0, col: 4 }, head: { line: 0, col: 12 } });
    expect(v.copyText()).toBe('**bold** c');
    v.setSel({ anchor: { line: 0, col: 4 }, head: { line: 0, col: 6 } });
    expect(v.copyText()).toBe('bo'); // partial span → plain text
  });
});

describe('Editor: Autoformat', () => {
  it('[] + space becomes a checkbox, undo restores the characters', () => {
    const v = make('');
    v.onText('[');
    v.onText(']');
    v.onText(' ');
    expect(v.doc.text()).toBe('- [ ] ');
    v.onKey(key('z', { mod: true }));
    expect(v.doc.text()).toBe('[] ');
  });

  it('``` becomes a closed code block', () => {
    const v = make('text');
    v.setSel({ anchor: { line: 0, col: 4 }, head: { line: 0, col: 4 } });
    v.onKey(key('Enter'));
    v.onText('`');
    v.onText('`');
    v.onText('`');
    expect(v.doc.text()).toBe('text\n```\n\n```');
    expect(v.blocks.map((b) => b.type)).toEqual(['para', 'code']);
  });

  it('typed block markers immediately become the block type', () => {
    const v = make('');
    v.onText('#');
    v.onText(' ');
    expect(v.blocks[0].type).toBe('heading');
  });
});

describe('Editor: Markdown source view', () => {
  const src = (content: string): EditorView => {
    const v = make(content);
    v.setSourceMode(true);
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    return v;
  };

  it('shows the raw source; every line can hold the caret', () => {
    const content = '# T\n\n---\n\n![a](/x.png)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n{{subpages}}\n\n```\ncode\n```';
    const v = src(content);
    expect(v.sourceMode).toBe(true);
    const lines = v.doc.lines;
    // nothing is hidden: one box per line with the source text
    const disp = v.blocks.flatMap((b) => (b.lay as { boxes: { disp: string }[] } | null)?.boxes.map((x) => x.disp) ?? []);
    expect(disp).toEqual(lines);
    expect(v.blocks.flatMap((b) => (b.lay as { hots: unknown[] } | null)?.hots ?? [])).toEqual([]);
    // the caret is never snapped away (fences, dividers, images, delimiter rows are editable)
    for (let line = 0; line < lines.length; line++) {
      for (const col of [0, lines[line].length]) {
        v.setSel({ anchor: { line, col }, head: { line, col } });
        expect(v.sel.head).toEqual({ line, col });
      }
    }
  });

  it('typing stays literal: no autoformat, no slash menu', () => {
    const v = src('');
    for (const ch of '- [ ] ') v.onText(ch);
    expect(v.doc.text()).toBe('- [ ] ');
    for (const ch of '```') v.onText(ch);
    v.onText('/');
    expect(v.doc.text()).toBe('- [ ] ```/');
  });

  it('Backspace and Delete work across lines', () => {
    const a = src('a\n---\nb');
    a.setSel({ anchor: { line: 2, col: 0 }, head: { line: 2, col: 0 } });
    a.onKey(key('Backspace'));
    expect(a.doc.text()).toBe('a\n---b');
    const b = src('a\n---\nb');
    b.setSel({ anchor: { line: 1, col: 3 }, head: { line: 1, col: 3 } });
    b.onKey(key('Delete'));
    expect(b.doc.text()).toBe('a\n---b');
    // deleting a selection takes exactly the selected source characters
    const c = src('a **b** c');
    c.setSel({ anchor: { line: 0, col: 2 }, head: { line: 0, col: 7 } });
    c.onKey(key('Backspace'));
    expect(c.doc.text()).toBe('a  c');
  });

  it('no table cells, no image alignment, copy yields the raw source', () => {
    const v = src('| a | b |\n| --- | --- |\n| 1 | 2 |\n\n![a](/x.png)');
    expect(v.cellAt({ line: 2, col: 3 })).toBeNull();
    v.setImageAlign(4, 'center');
    expect(v.doc.lines[4]).toBe('![a](/x.png)');
    v.setSel({ anchor: { line: 0, col: 0 }, head: { line: 0, col: 9 } });
    expect(v.copyText()).toBe('| a | b |');
    expect(v.copyHtml()).toBeNull();
  });

  it('switching back restores the rendered page', () => {
    const v = src('# Title\n\n- **Item**');
    v.setSourceMode(false);
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    expect(v.sourceMode).toBe(false);
    const disp = v.blocks.flatMap((b) => (b.lay as { boxes: { disp: string }[] } | null)?.boxes.map((x) => x.disp) ?? []).filter((s) => s !== '');
    expect(disp).toEqual(['Title', 'Item']);
    v.setSel({ anchor: { line: 0, col: 0 }, head: { line: 0, col: 0 } });
    expect(v.sel.head.col).toBe(2); // heading prefix is hidden again
  });
});

describe('Editor: tables can be deleted', () => {
  const T = '| a | b |\n| --- | --- |\n| 1 | 2 |';
  const at = (v: EditorView, line: number, col: number) => v.setSel({ anchor: { line, col }, head: { line, col } });

  it('"Delete table" removes the block (undo restores it)', () => {
    const v = make('before\n\n' + T + '\n\nafter');
    at(v, 3, 2);
    const cell = v.cellAt(v.sel.head)!;
    expect(cell).toMatchObject({ row: 1, c: 0 });
    v.tableOp('tableDel', cell.bi, cell.row, cell.c);
    expect(v.doc.text()).toBe('before\n\nafter'); // no double blank line
    expect(v.sel.head).toEqual({ line: 2, col: 0 }); // start of the line that moved up
    v.undo();
    expect(v.doc.text()).toBe('before\n\n' + T + '\n\nafter');
  });

  it('table at the end of the document: caret goes to the end of the previous line', () => {
    const v = make('text\n' + T);
    const cell = v.cellAt({ line: 1, col: 2 })!;
    v.tableOp('tableDel', cell.bi, cell.row, cell.c);
    expect(v.doc.text()).toBe('text');
    expect(v.sel.head).toEqual({ line: 0, col: 4 });
  });

  it('deleting the last column deletes the whole table', () => {
    const v = make('| a |\n| --- |\n| 1 |');
    const cell = v.cellAt({ line: 2, col: 2 })!;
    v.tableOp('colDel', cell.bi, cell.row, cell.c);
    expect(v.doc.text()).toBe('');
  });

  it('deleting the last data row still works', () => {
    const v = make(T);
    const cell = v.cellAt({ line: 2, col: 2 })!;
    v.tableOp('rowDel', cell.bi, cell.row, cell.c);
    expect(v.doc.lines.length).toBe(2); // header + delimiter
  });

  it('Backspace on the empty line below a table deletes that line', () => {
    const v = make(T + '\n');
    at(v, 3, 0);
    v.onKey(key('Backspace'));
    expect(v.doc.text()).toBe(T); // nothing was merged into the table row
    expect(v.sel.head).toEqual({ line: 2, col: 7 }); // end of the last cell
  });

  it('Backspace at the start of a text line below a table only moves the caret', () => {
    const v = make(T + '\nafter');
    at(v, 3, 0);
    v.onKey(key('Backspace'));
    expect(v.doc.text()).toBe(T + '\nafter');
    expect(v.sel.head).toEqual({ line: 2, col: 7 });
  });

  it('Backspace in the first cell of an empty table deletes the table', () => {
    const v = make('text\n\n|   |   |\n| --- | --- |\n|   |   |');
    at(v, 2, 2);
    expect(v.cellAt(v.sel.head)).toMatchObject({ row: 0, c: 0 });
    v.onKey(key('Backspace'));
    expect(v.doc.text()).toBe('text\n');
  });

  it('Backspace in the first cell of a filled table does nothing', () => {
    const v = make(T);
    at(v, 0, 2);
    expect(v.cellAt(v.sel.head)).toMatchObject({ row: 0, c: 0 });
    v.onKey(key('Backspace'));
    expect(v.doc.text()).toBe(T);
  });

  it('the context menu of a cell offers "Delete table"', () => {
    const menus: Menu[] = [];
    const hst = { ...host(), openMenu: (m: Menu) => { menus.push(m); }, closeMenu: () => undefined };
    const v = new EditorView(hst);
    v.load(page(T), false);
    v.focus(false);
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    at(v, 2, 2);
    const r = v.caretRect()!;
    const ev: UIEvent = { type: 'context', x: r.x + 1, y: r.y + 1, rx: 0, ry: 0, button: 0, shift: false, mod: false, alt: false, clicks: 1, touch: false, dx: 0, dy: 0, totalDx: 0, totalDy: 0, deltaMode: 0 };
    v.ev(ev, 'doc');
    const m = menus[menus.length - 1];
    expect(m.items.map((i) => i.label)).toEqual([
      'Row', 'Insert row above', 'Insert row below', 'Delete row',
      'Column', 'Insert column left', 'Insert column right', 'Delete column',
      'Alignment', 'Left', 'Center', 'Right',
      'Table', 'Delete table',
    ]);
    m.items.find((i) => i.label === 'Delete table')!.action!();
    expect(v.doc.text()).toBe('');
  });

  it('source mode stays plain text', () => {
    const v = make(T + '\n');
    v.setSourceMode(true);
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    at(v, 3, 0);
    v.onKey(key('Backspace'));
    expect(v.doc.text()).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |');
  });
});

describe('Editor: read-only', () => {
  it('ignores input, allows selection and copying', () => {
    const v = make('hello');
    v.setReadOnly(true);
    v.onText('x');
    v.onKey(key('Backspace'));
    v.onKey(key('Enter'));
    expect(v.doc.text()).toBe('hello');
    v.onKey(key('a', { mod: true }));
    expect(v.copyText()).toBe('hello');
    v.toggleTaskAtCaret();
    expect(v.doc.text()).toBe('hello');
  });

  it('setContentWidth sets the content width', () => {
    const v = make('x');
    v.setContentWidth(400);
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    expect(v.W).toBe(400);
    v.setContentWidth(0);
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    expect(v.W).toBe(1200 - 112);
  });
});

describe('Editor: Performance', () => {
  it('types in a 5000-line document in under 8 ms per frame', () => {
    const lines: string[] = ['# Performance test', ''];
    for (let i = 0; lines.length < 5000; i++) {
      const k = i % 10;
      if (k === 0) lines.push(`## Section ${i / 10 + 1}`);
      else if (k < 4) lines.push(`Line ${i}: Lorem ipsum dolor sit amet, **consectetur** adipiscing elit, sed do *eiusmod* tempor incididunt ut labore et dolore magna aliqua. Link to [[Welcome]] and \`code ${i}\`.`);
      else if (k < 7) lines.push(`- List item ${i} with ~~old~~ new text`);
      else if (k === 7) lines.push(`- [${i % 20 === 7 ? 'x' : ' '}] Task ${i}`);
      else lines.push('');
    }
    const v = make(lines.join('\n'));
    expect(v.lineCount).toBe(5000);
    // scroll to the middle and draw warm
    v.scroll.setY(20000);
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    v.setSel({ anchor: { line: 2500, col: 0 }, head: { line: 2500, col: 0 } });
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    const N = 30;
    let worst = 0;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) {
      const f0 = performance.now();
      v.onText(String.fromCharCode(97 + (i % 26)));
      v.draw(uiStub, dark, 0, 0, 1200, 800);
      worst = Math.max(worst, performance.now() - f0);
    }
    const avg = (performance.now() - t0) / N;
    expect(avg).toBeLessThan(8);
    expect(worst).toBeLessThan(40);
  });
});

describe('Editor: images (alignment, lightbox)', () => {
  const loaded: ImageHandle = { id: 7, ready: true, width: 300, height: 150, failed: false };
  function setup(content: string) {
    const menus: Menu[] = [];
    const closed: Menu[] = [];
    const hits: { x: number; y: number; w: number; h: number; arg: unknown }[] = [];
    const ui = { ...uiStub, hit: (x: number, y: number, w: number, h: number, _h: unknown, arg: unknown) => { hits.push({ x, y, w, h, arg }); } } as unknown as UI;
    const hst = { ...host(), ui, image: () => loaded, openMenu: (m: Menu) => { menus.push(m); }, closeMenu: (m?: Menu) => { if (m) closed.push(m); } };
    const v = new EditorView(hst);
    v.load(page(content), false);
    v.focus(false);
    v.draw(ui, dark, 0, 0, 1200, 800);
    hits.length = 0;
    v.draw(ui, dark, 0, 0, 1200, 800);
    const img = () => hits.filter((h) => h.arg === 'img');
    const ev = (type: UIEvent['type'], x: number, y: number): UIEvent =>
      ({ type, x, y, rx: 0, ry: 0, button: 0, shift: false, mod: false, alt: false, clicks: 1, touch: false, dx: 0, dy: 0, totalDx: 0, totalDy: 0, deltaMode: 0 });
    return { v, ui, menus, closed, hits, img, ev };
  }

  it('alignment is written into the alt text, caret stays, undo restores', () => {
    const { v } = setup('text\n![Photo](/a.png)\nmore');
    const caret = { ...v.sel.head };
    v.setImageAlign(1, 'center');
    expect(v.doc.lines[1]).toBe('![Photo|center](/a.png)');
    expect(v.imageAlignAt(1)).toBe('center');
    expect(v.sel.head).toEqual(caret);
    v.setImageAlign(1, 'right');
    expect(v.doc.lines[1]).toBe('![Photo|right](/a.png)');
    v.setImageAlign(1, 'left');
    expect(v.doc.lines[1]).toBe('![Photo](/a.png)');
    v.undo();
    expect(v.doc.lines[1]).toBe('![Photo|right](/a.png)');
    // no image in this line → nothing happens
    v.setImageAlign(0, 'center');
    expect(v.doc.lines[0]).toBe('text');
  });

  it('the image is drawn aligned (hit rectangle moves)', () => {
    const a = setup('![Photo](/a.png)');
    const b = setup('![Photo|right](/a.png)');
    const ra = a.img()[0];
    const rb = b.img()[0];
    expect(ra.w).toBe(300);
    expect(rb.x - ra.x).toBe(a.v.W - 300);
  });

  it('click on the image opens the lightbox, Esc closes it', () => {
    const { v, img, menus, closed, ev } = setup('![Photo|center](/a.png)');
    const r = img()[0];
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    v.ev(ev('down', cx, cy), 'img');
    v.ev(ev('up', cx, cy), 'img');
    v.ev(ev('click', cx, cy), 'img');
    expect(menus.length).toBe(1);
    const lb = menus[0] as Lightbox;
    expect(lb).toBeInstanceOf(Lightbox);
    expect(lb.url).toBe('/a.png');
    expect(lb.alt).toBe('Photo');
    expect(lb.img).toBe(loaded);
    expect(lb.contains()).toBe(true);
    expect(lb.onKey(key('Escape'))).toBe(true);
    expect(closed).toContain(lb);
    expect(v.lightbox).toBeNull();
  });

  it('click next to the image in the lightbox closes it, click on the image does not', () => {
    const { v, menus, closed, ev } = setup('![Photo](/a.png)');
    v.openLightbox(0);
    const lb = menus[0] as Lightbox;
    lb.draw(fake, uiStub, dark, 1200, 800);
    expect(lb.iw).toBe(300); // never scaled up
    lb.ev(ev('click', lb.ix + 5, lb.iy + 5), 'img');
    expect(closed.length).toBe(0);
    lb.ev(ev('click', 5, 5), 'bg');
    expect(closed).toContain(lb);
  });

  it('read-only: lightbox yes, alignment no', () => {
    const { v, menus } = setup('![Photo](/a.png)');
    v.setReadOnly(true);
    v.setImageAlign(0, 'center');
    expect(v.doc.lines[0]).toBe('![Photo](/a.png)');
    v.openLightbox(0);
    expect(menus[0]).toBeInstanceOf(Lightbox);
  });

  it('context menu on the image offers alignment', () => {
    const { v, img, menus, ev } = setup('![Photo](/a.png)');
    const r = img()[0];
    v.ev(ev('context', r.x + 4, r.y + 4), 'img');
    const m = menus[0];
    expect(m.items.map((i) => i.label)).toEqual(['Open image', 'Align', 'Left', 'Center', 'Right', 'Delete image']);
    m.items.find((i) => i.label === 'Center')!.action!();
    expect(v.doc.lines[0]).toBe('![Photo|center](/a.png)');
  });

  it('fitRect fits into the viewport without scaling up', () => {
    expect(fitRect(300, 150, 1000, 1000)).toEqual({ w: 300, h: 150 });
    expect(fitRect(2000, 1000, 1000, 800)).toEqual({ w: 1000, h: 500 });
    expect(fitRect(1000, 2000, 1000, 800)).toEqual({ w: 400, h: 800 });
    expect(fitRect(0, 0, 100, 100)).toEqual({ w: 0, h: 0 });
  });
});
