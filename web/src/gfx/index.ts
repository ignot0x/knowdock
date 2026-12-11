import type { CreateRenderer } from '../contracts';
import { Canvas2DRenderer } from './canvas2d';
import { loadFonts } from './fonts';
import { WebGL2Renderer } from './webgl2';

/**
 * Loads the fonts, tries WebGL2 and otherwise falls back to Canvas2D.
 * `forceCanvas2d` or `?canvas2d` in the URL force the fallback.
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
      console.warn('[gfx] WebGL2 not available, using Canvas2D', e);
    }
  }
  return new Canvas2DRenderer(canvas);
};
