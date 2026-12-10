/**
 * Overlay-Registrierung für Menüs, Dialoge, Palette und Einstellungen: Overlays werden direkt
 * gezeichnet (kein Einblend-Effekt).
 */
import type { Renderer } from '../contracts';
import { invalidate } from '../core/scheduler';
import type { UI } from './ui';

export class OverlayFx {
  private map = new Map<object, (r: Renderer, ui: UI) => void>();

  constructor(private r: Renderer, private ui: UI) {}

  /** Overlay öffnen: ab jetzt zeichnet draw(). */
  open(key: object, draw: (r: Renderer, ui: UI) => void): void {
    this.map.set(key, draw);
    invalidate();
  }

  /** Overlay schließen. */
  close(key: object): void {
    this.map.delete(key);
    invalidate();
  }

  /** Aktives Overlay zeichnen. */
  draw(key: object): void {
    this.map.get(key)?.(this.r, this.ui);
  }
}
