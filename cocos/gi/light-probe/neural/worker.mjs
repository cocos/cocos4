import { buildTriangleProxy } from './geometry.mjs';
import { learnProbePlacement } from './placement.mjs';
import { samplePilotField, trainSceneModel, workerNow } from './train.mjs';

export function trainProbeVolume(snapshot, placement, options, report = () => {}) {
    const start = workerNow();
    report('proxy', 0);
    const proxy = buildTriangleProxy(snapshot);
    const proxyMs = workerNow() - start;
    report('placement', 0);
    const placementStart = workerNow();
    const { positions, stats } = learnProbePlacement(proxy, placement, samplePilotField, report);
    const placementMs = workerNow() - placementStart;
    const artifact = trainSceneModel(proxy, { ...options, probes: positions }, report);
    artifact.placement = { positions, stats, placementMs };
    artifact.geometry = { triangles: snapshot.positions.length / 9, patches: artifact.training.patchCount };
    artifact.timings.proxyMs = proxyMs;
    return artifact;
}

function receive(data, postMessage) {
    if (data?.type !== 'train-volume') return;
    const { snapshot, placement, options, packaged } = data;
    try {
        const scene = packaged ? {
            positions: new Float32Array(snapshot.positions),
            albedos: new Float32Array(snapshot.albedos),
            twoSided: new Uint8Array(snapshot.twoSided),
            lightDomain: snapshot.lightDomain,
        } : snapshot;
        const artifact = trainProbeVolume(scene, placement, options, (phase, progress) => {
            postMessage({ type: 'progress', phase, progress });
        });
        if (packaged) {
            postMessage({
                type: 'result',
                artifact: {
                    ...artifact,
                    weights: artifact.weights.buffer,
                    validation: artifact.validation.map(({ position, expected }) => ({ position, expected: expected.buffer })),
                },
            });
        } else {
            postMessage({ type: 'result', artifact }, [artifact.weights.buffer]);
        }
    } catch (error) {
        postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
}

if (typeof worker !== 'undefined' && worker && typeof worker.onMessage === 'function') {
    worker.onMessage((data) => receive(data, (message) => worker.postMessage(message)));
} else if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
    self.addEventListener('message', ({ data }) => receive(data, (message, transfer) => self.postMessage(message, transfer ?? [])));
}
