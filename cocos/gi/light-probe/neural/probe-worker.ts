import { JSB, MINIGAME, RUNTIME_BASED } from 'internal:constants';
import { createWorker } from '../../../misc/worker';
import type { IWorker } from '../../../misc/worker';
import { neuralProbeWorkerSource } from './worker-source';

/** Geometry needs a Web Worker that can take ownership of typed geometry buffers. */
export function supportsGeometryProbeWorker (): boolean {
    return !JSB && !MINIGAME && !RUNTIME_BASED && typeof Worker === 'function';
}

export function openProbeWorker (path = 'workers/neural-probe.js'): IWorker {
    if (MINIGAME || RUNTIME_BASED) return createWorker(path);
    const url = URL.createObjectURL(new Blob([neuralProbeWorkerSource], { type: 'text/javascript' }));
    let worker: Worker;
    try {
        worker = new Worker(url);
    } finally {
        URL.revokeObjectURL(url);
    }
    return {
        postMessage: (message, transfer = []): void => worker.postMessage(message, transfer),
        onMessage: (listener): void => { worker.onmessage = ({ data }): void => listener(data); },
        onError: (listener): void => { worker.onerror = listener; },
        terminate: (): void => worker.terminate(),
    };
}
