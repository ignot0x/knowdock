/// <reference lib="webworker" />
import { LayoutEngine } from './engine';
import type { ToWorker } from './protocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const engine = new LayoutEngine((msg, transfer) => scope.postMessage(msg, transfer));
scope.onmessage = (e: MessageEvent<ToWorker>) => engine.handle(e.data);
