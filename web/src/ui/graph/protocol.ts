/** Nachrichten zwischen GraphView (Main) und Layout-Worker. */
export type ToWorker =
  | { type: 'init'; n: number; src: Int32Array; dst: Int32Array; kind: Uint8Array; pos: Float32Array | null; alpha: number }
  /** Positions-Buffer zur Wiederverwendung zurückgeben (Transferable) */
  | { type: 'buf'; buf: Float32Array }
  | { type: 'stop' };

export type FromWorker = { type: 'pos'; gen: number; pos: Float32Array };
