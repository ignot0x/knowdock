/**
 * Benchmark-/Demoseite für den Renderer (`/bench.html`).
 *  - Stress: 50k Glyphen + 10k Rechtecke, Scroll-Animation, FPS-Anzeige.
 *  - Vergleich: dieselbe Szene links WebGL2, rechts Canvas2D (Text-Gamma, Kerning, Emojis, Hairlines).
 * Steuerung per URL: ?mode=stress|compare, ?canvas2d (Backend im Stress-Modus erzwingen).
 */
import type { FontSpec, GraphData, Renderer } from '../contracts';
import { GraphView } from '../ui/graph';
import { dark, light } from '../ui/theme';
import { createRenderer } from './index';

const stage = document.getElementById('stage')!;
const statsEl = document.getElementById('stats')!;
const params = new URLSearchParams(location.search);
const mode = params.get('mode') === 'compare' ? 'compare' : params.get('mode') === 'graph' ? 'graph' : 'stress';
const forced = params.has('canvas2d');

for (const b of document.querySelectorAll<HTMLButtonElement>('#bar button[data-mode]')) {
  b.classList.toggle('on', b.dataset.mode === mode);
  b.onclick = () => {
    const p = new URLSearchParams(location.search);
    p.set('mode', b.dataset.mode!);
    location.search = p.toString();
  };
}
const backendBtn = document.getElementById('backend') as HTMLButtonElement;
backendBtn.textContent = forced ? 'Backend: Canvas2D (erzwungen)' : 'Backend: auto';
backendBtn.onclick = () => {
  const p = new URLSearchParams(location.search);
  if (forced) p.delete('canvas2d');
  else p.set('canvas2d', '');
  location.search = p.toString();
};

function addCanvas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  stage.appendChild(c);
  return c;
}

function fit(r: Renderer): void {
  const c = r.canvas;
  r.resize(c.clientWidth, c.clientHeight, devicePixelRatio || 1);
}

const WORDS =
  'knowdock Markdown Notizen Graph Wikilink Kerning AVATAR Typografie schnell eckig Hairline WebGL Atlas Glyphe Umbruch Caret Seite Suche Lorem ipsum dolor sit amet Äpfel Größe Straße façade naïve ÆØÅ ĳ Œuvre ŁÓDŹ'.split(
    ' ',
  );

function makeLines(count: number, len: number): string[] {
  let seed = 42;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let s = '';
    while (s.length < len) s += WORDS[Math.floor(rnd() * WORDS.length)] + ' ';
    out.push(s.slice(0, len).trimEnd());
  }
  return out;
}

// ------------------------------------------------------------------ Stress

async function stress(): Promise<void> {
  const r = await createRenderer(addCanvas(), { forceCanvas2d: forced });
  fit(r);
  addEventListener('resize', () => fit(r));
  (window as unknown as { __renderers: Renderer[] }).__renderers = [r];
  const fonts: FontSpec[] = [
    { family: 'sans', size: 10, weight: 400 },
    { family: 'sans', size: 10, weight: 600 },
    { family: 'mono', size: 10, weight: 400 },
    { family: 'sans', size: 10, weight: 400, italic: true },
  ];
  const LINE_LEN = 48;
  const lines = makeLines(Math.ceil(50000 / LINE_LEN), LINE_LEN);
  const colors = [0xe8eaedff, 0x9aa0a8ff, 0xc6ff3dff, 0xff4d3dff];

  let frames = 0;
  let fpsT = performance.now();
  let fps = 0;
  let cpu = 0;
  let info = '';
  const t0 = fpsT;

  const loop = (now: number) => {
    const t = (now - t0) / 1000;
    const w = r.canvas.clientWidth;
    const h = r.canvas.clientHeight;
    r.beginFrame(0x0e0f11ff);

    // 10k Rechtecke (100 × 100 Raster, animiert)
    const cw = w / 100;
    const ch = h / 100;
    for (let j = 0; j < 100; j++) {
      for (let i = 0; i < 100; i++) {
        const v = (Math.sin(t * 2 + i * 0.15 + j * 0.1) + 1) * 0.5;
        const a = (24 + v * 40) | 0;
        r.fillRect(i * cw, j * ch, cw - 1, ch - 1, (0x3a3f4600 | a) >>> 0);
      }
    }

    // 50k Glyphen: alle Zeilen sichtbar (Spalten dürfen sich überlappen), umlaufend gescrollt
    const LH = 11;
    const visRows = Math.max(1, Math.floor(h / LH));
    const cols = Math.ceil(lines.length / visRows);
    const colW = w / cols;
    const span = visRows * LH;
    const scroll = t * 120;
    r.pushClip(0, 0, w, h);
    for (let c = 0; c < cols; c++) {
      const x = 4 + c * colW;
      r.line(x - 2, 0, x - 2, h, 0x24272cff, 1);
      for (let k = 0; k < visRows; k++) {
        const idx = c * visRows + k;
        if (idx >= lines.length) break;
        let yy = (k * LH - scroll) % span;
        if (yy < 0) yy += span;
        r.text(lines[idx], x, yy + 9, fonts[idx & 3], colors[(idx >> 2) & 3]);
      }
    }
    r.popClip();
    for (let i = 0; i < 24; i++) {
      const a = t + (i / 24) * Math.PI * 2;
      r.circle(w / 2 + Math.cos(a) * 200, h / 2 + Math.sin(a) * 200, 6, 0xc6ff3dff);
      r.line(w / 2, h / 2, w / 2 + Math.cos(a) * 190, h / 2 + Math.sin(a) * 190, 0xc6ff3d80, 1);
    }
    r.fillRect(w - 268, h - 92, 260, 84, 0x000000ff);
    r.fillRect(w - 272, h - 96, 260, 84, 0x15171aff);
    r.strokeRect(w - 272, h - 96, 260, 84, 0x3a3f46ff, 1);
    r.text(`${r.kind}  ${fps.toFixed(0)} fps`, w - 260, h - 72, { family: 'mono', size: 14, weight: 700 }, 0xc6ff3dff);
    r.text(info, w - 260, h - 50, { family: 'mono', size: 11, weight: 400 }, 0xe8eaedff);
    r.text('Größe 👋🏽 🇩🇪 Kerning AVATAR', w - 260, h - 28, { family: 'sans', size: 13, weight: 500 }, 0xe8eaedff);

    const s = r.endFrame();
    cpu += s.frameMs;
    frames++;
    if (now - fpsT >= 1000) {
      fps = (frames * 1000) / (now - fpsT);
      const cpuMs = cpu / frames;
      info = `cpu ${cpuMs.toFixed(2)}ms  dc ${s.drawCalls}  quads ${s.quads}`;
      statsEl.textContent = `${r.kind} | ${fps.toFixed(1)} fps | CPU/Frame ${cpuMs.toFixed(2)} ms | draws ${s.drawCalls} | quads ${s.quads} | atlas ${s.atlasPages} Seite(n), ${(s.atlasFill * 100).toFixed(1)}%`;
      (window as unknown as { __bench: unknown }).__bench = { fps, cpuMs, ...s };
      frames = 0;
      cpu = 0;
      fpsT = now;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

// ------------------------------------------------------------------ Vergleich

function scene(r: Renderer): void {
  const w = r.canvas.clientWidth;
  const h = r.canvas.clientHeight;
  r.beginFrame(0x0e0f11ff);
  let y = 24;
  const sample = 'Wolf AVATAR Type „Kerning“ fi fl — 0123456789 Äöü ß ÆŒ ĳ Łódź';
  const emoji = 'Emoji 👋🏽 🇩🇪 👨‍👩‍👧 ❤️ 🚀 ✓ → ★';
  const rows: [FontSpec, string][] = [];
  for (const size of [11, 12, 13, 14, 16, 20, 28]) rows.push([{ family: 'sans', size, weight: 400 }, sample]);
  for (const weight of [500, 600, 700] as const) rows.push([{ family: 'sans', size: 14, weight }, sample]);
  rows.push([{ family: 'sans', size: 14, weight: 400, italic: true }, sample]);
  for (const weight of [400, 500, 700] as const) rows.push([{ family: 'mono', size: 13, weight }, 'const x = a => b !== c; // == != -> <= >= 0O1lI']);
  rows.push([{ family: 'sans', size: 16, weight: 400 }, emoji]);

  // dunkler Bereich
  for (const [f, s] of rows) {
    const m = r.fontMetrics(f);
    y += Math.ceil(m.lineHeight) + 2;
    const tw = r.text(s, 12, y, f, 0xe8eaedff);
    r.fillRect(12 + tw, y - m.ascent, 1, m.ascent + m.descent, 0xc6ff3d80);
  }
  // heller Bereich
  y += 16;
  const top = y;
  r.fillRect(0, top, w, h - top, 0xfafaf8ff);
  y += 4;
  for (const [f, s] of rows) {
    const m = r.fontMetrics(f);
    y += Math.ceil(m.lineHeight) + 2;
    if (y > h - 80) break;
    r.text(s, 12, y, f, 0x16181bff);
  }
  // Hairlines, Rahmen, Kreise, schräge Linien
  y = h - 70;
  for (let i = 0; i < 12; i++) r.line(12 + i * 6, y, 12 + i * 6, y + 50, 0x16181bff, 1);
  r.strokeRect(96, y, 50, 50, 0x16181bff, 1);
  r.strokeRect(156, y, 50, 50, 0xc6ff3dff, 2);
  r.fillRect(220 + 4, y + 4, 50, 46, 0x000000ff);
  r.fillRect(220, y, 50, 46, 0xc6ff3dff);
  for (let i = 0; i < 5; i++) r.circle(300 + i * 22, y + 25, 2 + i * 2, 0x16181bff);
  for (let i = 0; i < 8; i++) r.line(420, y, 420 + Math.cos(i * 0.2) * 60, y + Math.sin(i * 0.2) * 60, 0x16181bff, 1);
  r.pushAlpha(0.5);
  r.text('pushAlpha(0.5) Text', 500, y + 20, { family: 'sans', size: 14, weight: 500 }, 0x16181bff);
  r.popAlpha();
  r.pushClip(500, y + 28, 60, 20);
  r.text('Clip-Test abgeschnitten', 500, y + 44, { family: 'sans', size: 14, weight: 500 }, 0xff4d3dff);
  r.popClip();
  r.endFrame();
}

async function compare(): Promise<void> {
  const cl = addCanvas();
  const sep = document.createElement('div');
  sep.className = 'sep';
  stage.appendChild(sep);
  const cr = addCanvas();
  const left = await createRenderer(cl);
  const right = await createRenderer(cr, { forceCanvas2d: true });
  for (const [r, side] of [
    [left, 'left'],
    [right, 'right'],
  ] as const) {
    const l = document.createElement('div');
    l.className = 'label';
    l.style[side === 'left' ? 'left' : 'right'] = '4px';
    l.textContent = r.kind;
    document.body.appendChild(l);
  }
  let pending = false;
  const draw = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      fit(left);
      fit(right);
      scene(left);
      scene(right);
    });
  };
  (window as unknown as { __renderers: Renderer[]; __draw: () => void }).__renderers = [left, right];
  (window as unknown as { __draw: () => void }).__draw = draw;
  left.onInvalidate = draw;
  right.onInvalidate = draw;
  addEventListener('resize', draw);
  statsEl.textContent = 'links WebGL2-Atlas, rechts natives Canvas2D – identische Szene';
  draw();
}

// ------------------------------------------------------------------ Graph

function makeGraph(n: number): GraphData {
  let seed = 9;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const nodes: GraphData['nodes'] = [];
  const edges: GraphData['edges'] = [];
  const titles = makeLines(n, 28);
  for (let i = 0; i < n; i++) {
    const parent = i === 0 || rnd() < 0.15 ? null : String(Math.floor(Math.pow(rnd(), 2) * i));
    nodes.push({ id: String(i), title: titles[i], parentId: parent });
    if (parent !== null) edges.push({ src: parent, dst: String(i), kind: 'child' });
  }
  // Wikilinks: bevorzugt zu „populären" Seiten
  for (let k = 0; k < n * 0.8; k++) {
    const a = Math.floor(rnd() * n);
    const b = Math.floor(Math.pow(rnd(), 3) * n);
    if (a !== b) edges.push({ src: String(a), dst: String(b), kind: 'link' });
  }
  return { nodes, edges };
}

async function graph(): Promise<void> {
  const canvas = addCanvas();
  const r = await createRenderer(canvas, { forceCanvas2d: forced });
  let theme = dark;
  let dirty = false;
  let frames = 0;
  let opened = '';
  const requestFrame = () => {
    if (!dirty) {
      dirty = true;
      requestAnimationFrame(frame);
    }
  };
  const view = new GraphView(r, theme, { onOpen: (id) => ((opened = id), requestFrame()), requestFrame });
  const frame = () => {
    dirty = false;
    frames++;
    fit(r);
    view.layout(0, 0, canvas.clientWidth, canvas.clientHeight);
    r.beginFrame(theme.bg);
    view.draw();
    const s = r.endFrame();
    statsEl.textContent = `${r.kind} | Frames gesamt ${frames} | CPU ${s.frameMs.toFixed(2)} ms | quads ${s.quads}${opened ? ' | geöffnet: ' + opened : ''} | [t] Theme`;
  };
  r.onInvalidate = requestFrame;
  view.setData(makeGraph(2000));
  (window as unknown as { __graph: unknown }).__graph = { view, r, frames: () => frames };
  const rect = () => canvas.getBoundingClientRect();
  const pe = (type: 'down' | 'move' | 'up', e: PointerEvent) => {
    const b = rect();
    if (view.onPointer({ type, x: e.clientX - b.left, y: e.clientY - b.top, button: e.button })) e.preventDefault();
  };
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    pe('down', e);
  });
  canvas.addEventListener('pointermove', (e) => pe('move', e));
  canvas.addEventListener('pointerup', (e) => pe('up', e));
  canvas.addEventListener(
    'wheel',
    (e) => {
      const b = rect();
      if (view.onPointer({ type: 'wheel', x: e.clientX - b.left, y: e.clientY - b.top, deltaY: e.deltaY })) e.preventDefault();
    },
    { passive: false },
  );
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 't') {
      theme = theme === dark ? light : dark;
      view.setTheme(theme);
    }
  });
  addEventListener('resize', requestFrame);
  requestFrame();
}

if (mode === 'compare') void compare();
else if (mode === 'graph') void graph();
else void stress();
