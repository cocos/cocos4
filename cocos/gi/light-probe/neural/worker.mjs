import { finishGeometryWork } from '../../transport/geometry-guide.mjs';
import { buildTriangleProxy } from '../../geometry/triangle-proxy.mjs';
import { checkedProbeBounceCount } from '../../transport/settings.mjs';
import { learnProbePlacementSteps } from '../placement/adaptive.mjs';
import { decodeSnapshot, installProbeWorker as installRuntimeWorker } from './worker-runtime.mjs';
import { samplePilotFieldSteps, trainSceneModelSteps, workerNow } from './train.mjs';

function reuseProbePlacement(positions, stats, placement) {
    if (!Array.isArray(positions) || positions.length !== placement.count
        || !positions.every(point => Array.isArray(point) && point.length === 3 && point.every(
            (value, axis) => Number.isFinite(value) && value >= placement.min[axis] && value <= placement.max[axis],
        )) || new Set(positions.map(point => point.join(','))).size !== positions.length) {
        throw new Error('Fixed probe positions must match the configured volume and probe count.');
    }
    const counters = { candidates: 0, pilotCount: 0, validation: 0, learnedError: 0, baselineError: 0 };
    for (const key of Object.keys(counters)) {
        if (Number.isFinite(stats?.[key])) counters[key] = stats[key];
    }
    return { positions, stats: counters };
}

export function trainProbeVolume(...args) {
    return finishGeometryWork(trainProbeVolumeSteps(...args));
}

function* trainProbeVolumeSteps(snapshot, placement, options = {}, report = () => {}, exportSamples) {
    const start = workerNow();
    report('proxy', 0);
    const maximumBounces = checkedProbeBounceCount(options.maximumBounces);
    const baseProxy = buildTriangleProxy(snapshot);
    yield;
    let proxyMs = workerNow() - start;
    report('placement', 0);
    const placementStart = workerNow();
    const { positions, stats } = options.probePositions
        ? reuseProbePlacement(options.probePositions, options.probePlacementStats, placement)
        : yield* learnProbePlacementSteps(baseProxy, placement, (scene, points, count) => samplePilotFieldSteps(scene, points, count, maximumBounces), report);
    const placementMs = workerNow() - placementStart;
    if (options.probePositions) report('placement', 1);
    const referenceStart = workerNow();
    const proxy = options.lightKind === 'spot' ? baseProxy.spotlightProxy() : baseProxy;
    proxyMs += workerNow() - referenceStart;
    const artifact = yield* trainSceneModelSteps(proxy, { ...options, probes: positions }, report, exportSamples);
    artifact.placement = { positions, stats, placementMs };
    artifact.geometry = { triangles: snapshot.positions.length / 9, patches: artifact.training.patchCount };
    artifact.timings.proxyMs = proxyMs;
    return artifact;
}

function* receiveTraining(data, postMessage) {
    if (data?.type !== 'train-volume') return;
    const { snapshot, placement, options, packaged } = data;
    try {
        const scene = decodeSnapshot(snapshot, packaged);
        const cache = options?.sampleCache;
        const trainingOptions = packaged && cache ? {
            ...options,
            sampleCache: {
                ...cache,
                targets: new Float32Array(cache.targets),
                heldoutTargets: new Float32Array(cache.heldoutTargets),
            },
        } : options;
        let sampleCache;
        const artifact = yield* trainProbeVolumeSteps(scene, placement, trainingOptions, (phase, progress) => {
            postMessage({ type: 'progress', phase, progress });
        }, options?.captureSamples ? (value) => { sampleCache = value; } : undefined);
        if (packaged) {
            postMessage({
                type: 'result',
                artifact: {
                    ...artifact,
                    weights: artifact.weights.buffer,
                    validation: artifact.validation.map(({ position, expected }) => ({ position, expected: expected.buffer })),
                },
                ...(sampleCache ? {
                    sampleCache: { ...sampleCache, targets: sampleCache.targets.buffer, heldoutTargets: sampleCache.heldoutTargets.buffer },
                } : {}),
            });
        } else {
            const transfer = [artifact.weights.buffer];
            if (sampleCache) transfer.push(sampleCache.targets.buffer, sampleCache.heldoutTargets.buffer);
            postMessage({ type: 'result', artifact, ...(sampleCache ? { sampleCache } : {}) }, transfer);
        }
    } catch (error) {
        postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
}

export function installProbeWorker(transport) {
    installRuntimeWorker(transport, receiveTraining);
}
