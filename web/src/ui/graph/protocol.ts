/** Messages between GraphView (main) and the layout worker. */
export type ToWorker =
  | { type: 'init'; n: number; src: Int32Array; dst: Int32Array; kind: Uint8Array; pos: Float32Array | null; alpha: number }
  /** Return the positions buffer for reuse (transferable) */
  | { type: 'buf'; buf: Float32Array }
  | { type: 'stop' };

export type FromWorker = { type: 'pos'; gen: number; pos: Float32Array };
