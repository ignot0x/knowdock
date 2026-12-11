/**
 * Overlay registry for menus, dialogs, palette and settings: overlays are drawn directly
 * (no fade-in effect).
 */
import type { Renderer } from '../contracts';
import { invalidate } from '../core/scheduler';
import type { UI } from './ui';

export class OverlayFx {
  private map = new Map<object, (r: Renderer, ui: UI) => void>();

  constructor(private r: Renderer, private ui: UI) {}

  /** Open an overlay: draw() renders it from now on. */
  open(key: object, draw: (r: Renderer, ui: UI) => void): void {
    this.map.set(key, draw);
    invalidate();
  }

  /** Close an overlay. */
  close(key: object): void {
    this.map.delete(key);
    invalidate();
  }

  /** Draw the active overlay. */
  draw(key: object): void {
    this.map.get(key)?.(this.r, this.ui);
  }
}
