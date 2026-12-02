import { buildTriangleProxy } from './geometry.mjs';
import { learnProbePlacement } from './placement.mjs';
import { samplePilotField, trainSceneModel } from './train.mjs';

export function trainProbeVolume(snapshot, placement, options, report = () => {}) {
    const start = performance.now();
    report('proxy', 0);
    const proxy = buildTriangleProxy(snapshot);
    const proxyMs = performance.now() - start;
    report('placement', 0);
    const placementStart = performance.now();
    const { positions, stats } = learnProbePlacement(proxy, placement, samplePilotField, report);
    const placementMs = performance.now() - placementStart;
    const artifact = trainSceneModel(proxy, { ...options, probes: positions }, report);
    artifact.placement = { positions, stats, placementMs };
    artifact.geometry = { triangles: snapshot.positions.length / 9, patches: artifact.training.patchCount };
    artifact.timings.proxyMs = proxyMs;
    return artifact;
}

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
    globalThis.addEventListener('message', ({ data }) => {
        if (data.type !== 'train-volume') return;
        const { snapshot, placement, options } = data;
        try {
            const artifact = trainProbeVolume(snapshot, placement, options, (phase, progress) => {
                globalThis.postMessage({ type: 'progress', phase, progress });
            });
            globalThis.postMessage({ type: 'result', artifact }, [artifact.weights.buffer]);
        } catch (error) {
            globalThis.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
        }
    });
}
