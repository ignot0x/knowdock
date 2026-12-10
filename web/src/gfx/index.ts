import type { CreateRenderer } from '../contracts';
import { Canvas2DRenderer } from './canvas2d';
import { loadFonts } from './fonts';
import { WebGL2Renderer } from './webgl2';

/**
 * Lädt die Fonts, versucht WebGL2 und fällt sonst auf Canvas2D zurück.
 * `forceCanvas2d` oder `?canvas2d` in der URL erzwingen den Fallback.
 */
export const createRenderer: CreateRenderer = async (canvas, opts) => {
  await loadFonts();
  const force =
    opts?.forceCanvas2d === true ||
    (typeof location !== 'undefined' && new URLSearchParams(location.search).has('canvas2d'));
  if (!force) {
    try {
      const r = WebGL2Renderer.tryCreate(canvas);
      if (r) return r;
    } catch (e) {
      console.warn('[gfx] WebGL2 nicht verfügbar, nutze Canvas2D', e);
    }
  }
  return new Canvas2DRenderer(canvas);
};
