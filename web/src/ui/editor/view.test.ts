import { beforeAll, describe, expect, it } from 'vitest';
import type { FontSpec, ImageHandle, Page, Renderer, TextRun, WrappedLine } from '../../contracts';
import type { Input, Key } from '../input';
import type { UI } from '../ui';
import { dark, type Theme } from '../theme';
import { EditorView, type EditorHost } from './view';

/** Minimaler Renderer: feste Zeichenbreite, echter Wortumbruch */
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
  // der Editor nutzt window.setInterval/setTimeout für Caret-Blinken und Scrollbar-Ausblenden
  (globalThis as unknown as { window: unknown }).window = {
    setInterval: () => 0,
    clearInterval: () => undefined,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  };
});

describe('Editor: Syntax ist nie sichtbar', () => {
  it('zeigt im Block mit dem Caret keinen Präfix und keine Delimiter', () => {
    const v = make('# Titel\n\n- **Punkt** mit `code`\n\n> Zitat\n\n```\ncode\n```');
    v.setSel({ anchor: { line: 2, col: 2 }, head: { line: 2, col: 2 } });
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    const visible = v.blocks
      .flatMap((b) => (b.lay as { boxes: { disp: string }[] } | null)?.boxes.map((x) => x.disp) ?? [])
      .filter((s) => s !== '');
    expect(visible).toEqual(['Titel', 'Punkt mit code', 'Zitat', 'code']);
  });

  it('Caret und Selektion springen nie in versteckte Syntax', () => {
    const v = make('a **b** c');
    // Spalte 2 liegt im öffnenden `**`
    v.setSel({ anchor: { line: 0, col: 2 }, head: { line: 0, col: 2 } });
    expect(v.sel.head.col).toBe(4);
    // Spalte 6 liegt im schließenden `**`
    v.setSel({ anchor: { line: 0, col: 6 }, head: { line: 0, col: 6 } });
    expect(v.sel.head.col).toBe(7);
    // Listen-Präfix: Caret landet hinter dem Marker
    const l = make('- Punkt');
    l.setSel({ anchor: { line: 0, col: 0 }, head: { line: 0, col: 0 } });
    expect(l.sel.head.col).toBe(2);
  });

  it('Pfeiltasten gehen nur über sichtbare Zeichen', () => {
    const v = make('a **b** c');
    v.setSel({ anchor: { line: 0, col: 1 }, head: { line: 0, col: 1 } });
    v.onKey(key('ArrowRight'));
    expect(v.sel.head.col).toBe(4);
    v.onKey(key('ArrowRight'));
    expect(v.sel.head.col).toBe(7);
    v.onKey(key('ArrowLeft'));
    expect(v.sel.head.col).toBe(4);
  });

  it('Pfeil hoch/runter überspringt Trennlinie und Code-Fences', () => {
    // 0 oben · 1 leer · 2 --- · 3 leer · 4 unten · 5 leer · 6 ``` · 7 code · 8 ``` · 9 leer · 10 ende
    const v = make('oben\n\n---\n\nunten\n\n```\ncode\n```\n\nende');
    v.setSel({ anchor: { line: 4, col: 0 }, head: { line: 4, col: 0 } });
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    v.onKey(key('ArrowUp'));
    expect(v.sel.head.line).toBe(3);
    v.onKey(key('ArrowUp')); // über die Trennlinie hinweg
    expect(v.sel.head.line).toBe(1);
    v.onKey(key('ArrowDown')); // wieder nach unten über die Trennlinie
    expect(v.sel.head.line).toBe(3);
    v.setSel({ anchor: { line: 9, col: 0 }, head: { line: 9, col: 0 } });
    v.draw(uiStub, dark, 0, 0, 1200, 800);
    v.onKey(key('ArrowUp')); // über den schließenden Fence hinweg in den Code
    expect(v.sel.head.line).toBe(7);
  });

  it('Backspace löscht ein Zeichen samt seiner Formatierung', () => {
    const v = make('a **b** c');
    v.setSel({ anchor: { line: 0, col: 7 }, head: { line: 0, col: 7 } });
    v.onKey(key('Backspace'));
    expect(v.doc.text()).toBe('a  c');
  });

  it('Backspace am Anfang macht aus Überschrift/Listepunkt/Zitat einen Absatz', () => {
    for (const [src, want] of [['# Titel', 'Titel'], ['- Punkt', 'Punkt'], ['> Zitat', 'Zitat'], ['1. Punkt', 'Punkt']] as const) {
      const v = make(src);
      v.setSel({ anchor: { line: 0, col: 0 }, head: { line: 0, col: 0 } });
      v.onKey(key('Backspace'));
      expect(v.doc.text()).toBe(want);
    }
  });

  it('Enter in einem leeren Listenpunkt beendet die Liste', () => {
    const v = make('- ');
    v.setSel({ anchor: { line: 0, col: 2 }, head: { line: 0, col: 2 } });
    v.onKey(key('Enter'));
    expect(v.doc.text()).toBe('');
  });

  it('Kopieren liefert gültiges Markdown', () => {
    const v = make('a **bold** c');
    v.setSel({ anchor: { line: 0, col: 4 }, head: { line: 0, col: 8 } });
    expect(v.copyText()).toBe('**bold**'); // ganzer Span → Markup bleibt erhalten
    v.setSel({ anchor: { line: 0, col: 4 }, head: { line: 0, col: 12 } });
    expect(v.copyText()).toBe('**bold** c');
    v.setSel({ anchor: { line: 0, col: 4 }, head: { line: 0, col: 6 } });
    expect(v.copyText()).toBe('bo'); // angeschnittener Span → reiner Text
  });
});

describe('Editor: Autoformat', () => {
  it('[] + Leerzeichen wird zur Checkbox, Undo stellt die Zeichen wieder her', () => {
    const v = make('');
    v.onText('[');
    v.onText(']');
    v.onText(' ');
    expect(v.doc.text()).toBe('- [ ] ');
    v.onKey(key('z', { mod: true }));
    expect(v.doc.text()).toBe('[] ');
  });

  it('``` wird zu einem geschlossenen Codeblock', () => {
    const v = make('text');
    v.setSel({ anchor: { line: 0, col: 4 }, head: { line: 0, col: 4 } });
    v.onKey(key('Enter'));
    v.onText('`');
    v.onText('`');
    v.onText('`');
    expect(v.doc.text()).toBe('text\n```\n\n```');
    expect(v.blocks.map((b) => b.type)).toEqual(['para', 'code']);
  });

  it('getippte Block-Marker werden sofort zum Blocktyp', () => {
    const v = make('');
    v.onText('#');
    v.onText(' ');
    expect(v.blocks[0].type).toBe('heading');
  });
});

describe('Editor: Nur lesen', () => {
  it('ignoriert Eingaben, lässt Auswahl und Kopieren zu', () => {
    const v = make('hallo');
    v.setReadOnly(true);
    v.onText('x');
    v.onKey(key('Backspace'));
    v.onKey(key('Enter'));
    expect(v.doc.text()).toBe('hallo');
    v.onKey(key('a', { mod: true }));
    expect(v.copyText()).toBe('hallo');
    v.toggleTaskAtCaret();
    expect(v.doc.text()).toBe('hallo');
  });

  it('setContentWidth legt die Inhaltsbreite fest', () => {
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
  it('tippt in einem 5000-Zeilen-Dokument unter 8 ms pro Frame', () => {
    const lines: string[] = ['# Performance-Test', ''];
    for (let i = 0; lines.length < 5000; i++) {
      const k = i % 10;
      if (k === 0) lines.push(`## Abschnitt ${i / 10 + 1}`);
      else if (k < 4) lines.push(`Zeile ${i}: Lorem ipsum dolor sit amet, **consectetur** adipiscing elit, sed do *eiusmod* tempor incididunt ut labore et dolore magna aliqua. Verweis auf [[Willkommen]] und \`code ${i}\`.`);
      else if (k < 7) lines.push(`- Listenpunkt ${i} mit ~~altem~~ neuem Text`);
      else if (k === 7) lines.push(`- [${i % 20 === 7 ? 'x' : ' '}] Aufgabe ${i}`);
      else lines.push('');
    }
    const v = make(lines.join('\n'));
    expect(v.lineCount).toBe(5000);
    // in die Mitte scrollen und warm zeichnen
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
