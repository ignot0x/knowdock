import { afterEach, describe, expect, it } from 'vitest';
import type { GraphData, Renderer } from '../../contracts';
import { dark } from '../theme';
import { GraphView } from './view';

// In Node gibt es keinen Worker → GraphView nutzt die Inline-Engine; draw() wird nicht aufgerufen.
const fakeRenderer = {} as Renderer;
const data: GraphData = {
  nodes: [
    { id: 'a', title: 'A', parentId: null },
    { id: 'b', title: 'B', parentId: 'a' },
  ],
  edges: [{ src: 'a', dst: 'b', kind: 'link' }],
};

type Cam = { scale: number; tx: number; ty: number; pos: Float32Array };
let views: GraphView[] = [];
afterEach(() => {
  for (const v of views) v.destroy();
  views = [];
});

async function make(onOpen: (id: string) => void = () => {}) {
  const v = new GraphView(fakeRenderer, dark, { onOpen, requestFrame: () => {} });
  views.push(v);
  v.layout(0, 0, 800, 600);
  v.setData(data);
  const cam = v as unknown as Cam;
  // Das Layout wird im Hintergrund berechnet (Inline-Engine, in Stücken per setTimeout)
  for (let i = 0; i < 400 && !cam.pos; i++) await new Promise((r) => setTimeout(r, 5));
  return { v, cam };
}
const world = (c: Cam, x: number, y: number) => [(x - c.tx) / c.scale, (y - c.ty) / c.scale];

describe('GraphView Pinch', () => {
  it('zwei Finger: Abstand verdoppeln → Zoom ×2, Mittelpunkt bleibt fix', async () => {
    const { v, cam } = await make();
    const s0 = cam.scale;
    const w0 = world(cam, 400, 300);
    v.onPointer({ type: 'down', x: 380, y: 300, pointerId: 1, pointerType: 'touch' });
    v.onPointer({ type: 'down', x: 420, y: 300, pointerId: 2, pointerType: 'touch' });
    v.onPointer({ type: 'move', x: 360, y: 300, pointerId: 1, pointerType: 'touch' });
    v.onPointer({ type: 'move', x: 440, y: 300, pointerId: 2, pointerType: 'touch' });
    expect(cam.scale / s0).toBeCloseTo(2, 5);
    const w1 = world(cam, 400, 300);
    expect(w1[0]).toBeCloseTo(w0[0], 4);
    expect(w1[1]).toBeCloseTo(w0[1], 4);
  });

  it('zwei Finger parallel verschieben → Pan ohne Zoom; danach ein Finger weiter pannen, kein Klick', async () => {
    let opened = 0;
    const { v, cam } = await make(() => opened++);
    const s0 = cam.scale;
    const tx0 = cam.tx;
    v.onPointer({ type: 'down', x: 100, y: 100, pointerId: 1, pointerType: 'touch' });
    v.onPointer({ type: 'down', x: 200, y: 100, pointerId: 2, pointerType: 'touch' });
    v.onPointer({ type: 'move', x: 150, y: 100, pointerId: 1 });
    v.onPointer({ type: 'move', x: 250, y: 100, pointerId: 2 });
    expect(cam.scale).toBeCloseTo(s0, 6);
    expect(cam.tx - tx0).toBeCloseTo(50, 4);
    v.onPointer({ type: 'up', x: 150, y: 100, pointerId: 1 });
    v.onPointer({ type: 'move', x: 270, y: 100, pointerId: 2 });
    expect(cam.tx - tx0).toBeCloseTo(70, 4);
    v.onPointer({ type: 'up', x: 270, y: 100, pointerId: 2, pointerType: 'touch' });
    expect(opened).toBe(0);
  });

  it('ohne pointerId unverändert: Tap auf Knoten öffnet, Wheel zoomt', async () => {
    const opened: string[] = [];
    const { v, cam } = await make((id) => opened.push(id));
    const x = cam.pos[0] * cam.scale + cam.tx;
    const y = cam.pos[1] * cam.scale + cam.ty;
    expect(v.onPointer({ type: 'down', x, y, button: 0 })).toBe(true);
    v.onPointer({ type: 'up', x, y });
    expect(opened).toEqual(['a']);
    const s0 = cam.scale;
    v.onPointer({ type: 'wheel', x: 400, y: 300, deltaY: -100 });
    expect(cam.scale).toBeGreaterThan(s0);
  });

  it('Tap mit pointerId öffnet ebenfalls', async () => {
    const opened: string[] = [];
    const { v, cam } = await make((id) => opened.push(id));
    const x = cam.pos[2] * cam.scale + cam.tx;
    const y = cam.pos[3] * cam.scale + cam.ty;
    v.onPointer({ type: 'down', x, y, pointerId: 7, pointerType: 'touch', button: 0 });
    v.onPointer({ type: 'up', x, y, pointerId: 7, pointerType: 'touch' });
    expect(opened).toEqual(['b']);
  });
});
