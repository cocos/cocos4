import { JSB, MINIGAME, RUNTIME_BASED } from 'internal:constants';
import type { ProbeModel, ProbeSceneSnapshot } from './types';

export interface AutomaticProbeCorrectionOptions {
    maxPoses?: number;
    holdoutPoses?: number;
    receiverSites?: number;
    raysPerProbe?: number;
    spotRays?: number;
    planarRays?: 32 | 64 | 96;
    maxDonors?: number;
    maxSamples?: number;
    maxRegions?: number;
    radius?: number;
    angularRadius?: number;
    coverage?: number;
    darkThreshold?: number;
    severeThreshold?: number;
    brightRegressionLimit?: number;
    seed?: number;
}

export interface AutomaticProbeCorrectionLight {
    kind: 'omni' | 'spot';
    range: number;
    coneCosine?: number;
    softness?: number;
}

export interface AutomaticProbeCorrectionResult {
    asset: { format: 'cocos-neural-probe-local-correction-v1'; models: unknown[] };
    report: { models: unknown[]; captureMs?: number; totalMs?: number };
}

export type AutomaticProbeCorrectionProgress = (phase: string, fraction: number) => void;

type BakeReply = { type: 'progress'; phase: string; fraction: number }
    | { type: 'result'; result: AutomaticProbeCorrectionResult }
    | { type: 'error'; message: string };

/** The bake owns a dedicated browser Worker. Runtime correction does not open it. */
export async function bakeProbeCorrectionInWorker (
    snapshot: ProbeSceneSnapshot,
    models: readonly ProbeModel[],
    lights: readonly AutomaticProbeCorrectionLight[],
    options: AutomaticProbeCorrectionOptions,
    signal: AbortSignal,
    progress: AutomaticProbeCorrectionProgress,
): Promise<AutomaticProbeCorrectionResult> {
    if (JSB || MINIGAME || RUNTIME_BASED || typeof Worker !== 'function') {
        throw new Error('Bake automatic probe correction in Creator or in a desktop browser.');
    }
    const { automaticProbeCorrectionWorkerSource } = await import('./automatic-probe-correction-worker-source');
    if (signal.aborted) throw new Error('Automatic probe correction bake was cancelled.');
    const url = URL.createObjectURL(new Blob([automaticProbeCorrectionWorkerSource], { type: 'text/javascript' }));
    let worker: Worker | undefined;
    let cancel: (() => void) | undefined;
    try {
        const instance = worker = new Worker(url);
        return await new Promise<AutomaticProbeCorrectionResult>((resolve, reject) => {
            cancel = (): void => reject(new Error('Automatic probe correction bake was cancelled.'));
            instance.onmessage = ({ data }): void => {
                const reply = data as BakeReply | undefined;
                if (reply?.type === 'progress' && typeof reply.phase === 'string' && Number.isFinite(reply.fraction)) {
                    try { progress(reply.phase, reply.fraction); } catch (error) { reject(error); }
                } else if (reply?.type === 'result' && reply.result?.asset?.format === 'cocos-neural-probe-local-correction-v1'
                    && Array.isArray(reply.result.asset.models) && Array.isArray(reply.result.report?.models)) {
                    resolve(reply.result);
                } else reject(new Error(reply?.type === 'error' ? reply.message : 'Invalid automatic probe correction Worker reply.'));
            };
            instance.onerror = (error): void => reject(new Error(error.message || 'Automatic probe correction Worker failed.'));
            instance.onmessageerror = (): void => reject(new Error('Automatic probe correction Worker could not transfer its result.'));
            signal.addEventListener('abort', cancel, { once: true });
            instance.postMessage(
                { snapshot, models, lights, options },
                [snapshot.positions.buffer, snapshot.albedos.buffer, snapshot.twoSided.buffer],
            );
        });
    } finally {
        if (cancel) signal.removeEventListener('abort', cancel);
        worker?.terminate();
        URL.revokeObjectURL(url);
    }
}
