import { buildTriangleProxy } from './geometry.mjs';
import { constrainProbePrediction, createProbeGeometryGuideFromProxy, createReceiverGeometryScene } from './geometry-guide.mjs';
import { learnProbePlacement } from './placement.mjs';
import { bakeProbeDepthVisibility } from './probe-visibility-bake.mjs';
import { samplePilotField, trainSceneModel, workerNow } from './train.mjs';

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

export function trainProbeVolume(snapshot, placement, options = {}, report = () => {}, exportSamples) {
    const start = workerNow();
    report('proxy', 0);
    const baseProxy = buildTriangleProxy(snapshot);
    let proxyMs = workerNow() - start;
    report('placement', 0);
    const placementStart = workerNow();
    const { positions, stats } = options.probePositions
        ? reuseProbePlacement(options.probePositions, options.probePlacementStats, placement)
        : learnProbePlacement(baseProxy, placement, samplePilotField, report);
    const placementMs = workerNow() - placementStart;
    if (options.probePositions) report('placement', 1);
    const referenceStart = workerNow();
    const proxy = options.lightKind === 'spot' ? baseProxy.spotlightProxy() : baseProxy;
    proxyMs += workerNow() - referenceStart;
    const artifact = trainSceneModel(proxy, { ...options, probes: positions }, report, exportSamples
        ? (sampleCache) => exportSamples({ ...sampleCache, placementStats: stats })
        : undefined);
    artifact.placement = { positions, stats, placementMs };
    artifact.geometry = { triangles: snapshot.positions.length / 9, patches: artifact.training.patchCount };
    artifact.timings.proxyMs = proxyMs;
    return artifact;
}

let geometryGuide;
let makeReceiverGuide;
let receiverGuide;
let receiverPositions;
let planarGuide;
let pointDepth;
const emptyReceiverStatistics = { probeCount: 0, raysPerProbe: 0, maximumBounces: 0, pathVertices: 0 };

function initializeReceiverScene(scene) {
    makeReceiverGuide = scene.createReceiverGuide;
    planarGuide = scene.planarGuide;
    pointDepth = scene.pointDepth;
    receiverGuide = undefined;
    receiverPositions = undefined;
}

function receive(data, postMessage) {
    if (data?.type === 'geometry-guide-init' || data?.type === 'geometry-guide-evaluate'
        || data?.type === 'geometry-guide-prepare-receivers' || data?.type === 'geometry-guide-evaluate-receivers'
        || data?.type === 'geometry-guide-prepare-planar' || data?.type === 'geometry-guide-evaluate-planar'
        || data?.type === 'geometry-guide-init-receiver-scene' || data?.type === 'geometry-guide-point-depth') {
        try {
            if (data.type === 'geometry-guide-init') {
                const proxy = buildTriangleProxy(data.snapshot);
                const { placement, spotRays, maximumBounces } = data.options ?? {};
                if (!data.positions && !placement) throw new Error('Geometry probe positions or a placement volume are required.');
                const positions = data.positions ?? learnProbePlacement(proxy, placement, samplePilotField).positions;
                geometryGuide = createProbeGeometryGuideFromProxy(proxy, positions, { spotRays, maximumBounces });
                initializeReceiverScene(geometryGuide);
                const occluders = data.receiverDistance === undefined ? undefined : geometryGuide.receiverOccluders();
                const visibility = occluders || data.receiverDistance === undefined ? undefined : geometryGuide.receiverVisibility(data.receiverDistance);
                const transfer = occluders ? [occluders.bounds.buffer, occluders.links.buffer, occluders.triangles.buffer]
                    : visibility ? [visibility.depths.buffer] : [];
                postMessage({ type: 'geometry-guide-ready', id: data.id, positions, statistics: geometryGuide.statistics, visibility, occluders }, transfer);
            } else if (data.type === 'geometry-guide-init-receiver-scene') {
                initializeReceiverScene(createReceiverGeometryScene(data.snapshot));
                postMessage({ type: 'geometry-guide-receivers-ready', id: data.id, statistics: emptyReceiverStatistics });
            } else if (data.type === 'geometry-guide-point-depth') {
                if (!pointDepth) throw new Error('Point depth requires an initialized geometry scene.');
                const { position, range, resolution } = data;
                const depth = pointDepth(position, range, resolution);
                postMessage({ type: 'geometry-guide-point-depth-result', id: data.id, resolution, depth }, [depth.buffer]);
            } else if (data.type === 'geometry-guide-prepare-planar') {
                if (!planarGuide) throw new Error('Geometry-guided planar receivers require an initialized scene.');
                const statistics = planarGuide.prepare(data.sites, data.raysPerSite);
                postMessage({ type: 'geometry-guide-planar-ready', id: data.id, ...statistics });
            } else if (data.type === 'geometry-guide-prepare-receivers') {
                if (!makeReceiverGuide || !Array.isArray(data.positions)) {
                    throw new Error('Geometry-guided receivers require an initialized scene and an ordered receiver batch.');
                }
                const { positions } = data;
                const unchanged = receiverPositions?.length === positions.length
                    && positions.every((point, i) => point?.length === 3 && receiverPositions[i].every((v, j) => v === point[j]));
                if (!unchanged) {
                    receiverGuide = positions.length ? makeReceiverGuide(positions) : undefined;
                    receiverPositions = positions;
                }
                const statistics = receiverGuide?.statistics ?? emptyReceiverStatistics;
                postMessage({ type: 'geometry-guide-receivers-ready', id: data.id, statistics });
            } else {
                const planar = data.type === 'geometry-guide-evaluate-planar';
                const local = planar || data.type === 'geometry-guide-evaluate-receivers';
                const guide = planar ? planarGuide : local ? receiverGuide : geometryGuide;
                if (!guide || !Array.isArray(data.poses) || !data.poses.length || data.poses.length > (local ? 4 : 64)) {
                    throw new Error('Geometry-guided probe evaluation requires an initialized field and a bounded batch.');
                }
                const values = data.poses.map(({ input, kind, range, prediction }) => {
                    const baseline = guide.evaluate(input, kind, range);
                    return local ? baseline : constrainProbePrediction(prediction, baseline);
                });
                postMessage({ type: 'geometry-guide-result', id: data.id, values }, values.map(value => value.buffer));
            }
        } catch (error) {
            postMessage({ type: 'geometry-guide-error', id: data.id, message: error instanceof Error ? error.message : String(error) });
        }
        return;
    }
    if (data?.type === 'bake-probe-visibility') {
        try {
            const visibility = bakeProbeDepthVisibility(data.snapshot, data.positions, data.maxDistance);
            postMessage({ type: 'visibility', visibility }, [visibility.depths.buffer]);
        } catch (error) {
            postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
        }
        return;
    }
    if (data?.type !== 'train-volume') return;
    const { snapshot, placement, options, packaged } = data;
    try {
        const scene = packaged ? {
            positions: new Float32Array(snapshot.positions),
            albedos: new Float32Array(snapshot.albedos),
            twoSided: new Uint8Array(snapshot.twoSided),
            lightDomain: snapshot.lightDomain,
        } : snapshot;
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
        const artifact = trainProbeVolume(scene, placement, trainingOptions, (phase, progress) => {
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

if (typeof worker !== 'undefined' && worker && typeof worker.onMessage === 'function') {
    worker.onMessage((data) => receive(data, (message) => worker.postMessage(message)));
} else if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
    self.addEventListener('message', ({ data }) => receive(data, (message, transfer) => self.postMessage(message, transfer ?? [])));
}
