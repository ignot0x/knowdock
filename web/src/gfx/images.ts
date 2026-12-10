import type { ImageHandle } from '../contracts';

/** Gemeinsame Bildverwaltung: fetch + createImageBitmap, Ref-Counting pro URL. */
export class ImageRec implements ImageHandle {
  ready = false;
  failed = false;
  width = 0;
  height = 0;
  bitmap: ImageBitmap | null = null;
  /** Renderer-spezifisch (WebGLTexture) */
  tex: unknown = null;
  refs = 1;
  constructor(
    readonly id: number,
    readonly url: string,
  ) {}
}

export class ImageStore {
  private byUrl = new Map<string, ImageRec>();
  private nextId = 1;
  private destroyed = false;

  constructor(
    private onReady: (rec: ImageRec) => void,
    private onFree: (rec: ImageRec) => void,
  ) {}

  load(url: string): ImageRec {
    let rec = this.byUrl.get(url);
    if (rec) {
      rec.refs++;
      return rec;
    }
    rec = new ImageRec(this.nextId++, url);
    this.byUrl.set(url, rec);
    const r = rec;
    fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      })
      .then((blob) => createImageBitmap(blob, { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'default' }))
      .then((bmp) => {
        if (this.destroyed || r.refs <= 0) {
          bmp.close();
          return;
        }
        r.bitmap = bmp;
        r.width = bmp.width;
        r.height = bmp.height;
        r.ready = true;
        this.onReady(r);
      })
      .catch(() => {
        r.failed = true;
        if (!this.destroyed && r.refs > 0) this.onReady(r);
      });
    return rec;
  }

  release(h: ImageHandle): void {
    const rec = h as ImageRec;
    if (!(rec instanceof ImageRec) || rec.refs <= 0) return;
    if (--rec.refs > 0) return;
    this.byUrl.delete(rec.url);
    this.onFree(rec);
    rec.bitmap?.close();
    rec.bitmap = null;
    rec.ready = false;
  }

  all(): IterableIterator<ImageRec> {
    return this.byUrl.values();
  }

  destroy(): void {
    this.destroyed = true;
    for (const rec of this.byUrl.values()) {
      this.onFree(rec);
      rec.bitmap?.close();
      rec.bitmap = null;
      rec.refs = 0;
    }
    this.byUrl.clear();
  }
}
