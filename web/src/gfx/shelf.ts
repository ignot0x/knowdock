/**
 * Shelf-Packer für den Glyph-Atlas. Regale (shelves) mit fester Höhe werden von
 * oben nach unten geöffnet; ein Rechteck kommt ins am besten passende Regal
 * (kleinste ausreichende Höhe, höchstens ~30 % Verschnitt), sonst in ein neues.
 * `alloc` liefert das Ergebnis über outX/outY (keine Allokation).
 */
export class ShelfPacker {
  private shelfY: number[] = [];
  private shelfH: number[] = [];
  private shelfX: number[] = [];
  private nextY = 0;
  /** Summe der belegten Fläche (inkl. Padding) */
  usedArea = 0;
  outX = 0;
  outY = 0;

  constructor(
    readonly width: number,
    readonly height: number,
    readonly padding = 1,
  ) {}

  reset(): void {
    this.shelfY.length = 0;
    this.shelfH.length = 0;
    this.shelfX.length = 0;
    this.nextY = 0;
    this.usedArea = 0;
  }

  get fill(): number {
    return this.usedArea / (this.width * this.height);
  }

  alloc(w: number, h: number): boolean {
    const pw = w + this.padding;
    const ph = h + this.padding;
    if (pw > this.width || ph > this.height) return false;
    let best = -1;
    let bestH = Infinity;
    const n = this.shelfH.length;
    for (let i = 0; i < n; i++) {
      const sh = this.shelfH[i];
      if (sh >= ph && sh < bestH && sh <= ph * 1.3 + 4 && this.shelfX[i] + pw <= this.width) {
        best = i;
        bestH = sh;
      }
    }
    if (best < 0) {
      // neues Regal; Höhe auf 4er-Raster aufrunden, damit ähnliche Glyphen es teilen
      const sh = Math.min(this.height, (ph + 3) & ~3);
      if (this.nextY + sh > this.height) {
        // letzter Versuch: exakte Höhe
        if (this.nextY + ph > this.height) return false;
        best = this.openShelf(ph);
      } else best = this.openShelf(sh);
    }
    this.outX = this.shelfX[best];
    this.outY = this.shelfY[best];
    this.shelfX[best] += pw;
    this.usedArea += pw * ph;
    return true;
  }

  private openShelf(h: number): number {
    this.shelfY.push(this.nextY);
    this.shelfH.push(h);
    this.shelfX.push(0);
    this.nextY += h;
    return this.shelfH.length - 1;
  }
}
