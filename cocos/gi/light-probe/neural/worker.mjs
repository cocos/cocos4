import { buildTriangleProxy } from './geometry.mjs';
import {
    constrainProbePrediction, createProbeGeometryGuideFromProxy, createProbeGeometryGuideSteps,
    createReceiverGeometryFromProxy, finishGeometryWork,
} from './geometry-guide.mjs';
import {
    boxReceiverRayCount, coarsePlanarRayCount, createGeometrySurfaceCache, decodeGeometrySurfaceCache,
    checkedProbeBounceCount, defaultProbeRayCount, encodeGeometrySurfaceCache, planarBounceCount,
} from './geometry-surface-cache.mjs';
import { compressedSurfaceCacheRevision, decompressGeometrySurfaceCachePayload } from './geometry-surface-cache-compression.mjs';
import { learnProbePlacement } from './placement.mjs';
import { bakeProbeDepthVisibility, bakeProbeDepthVisibilityFromProxy } from './probe-visibility-bake.mjs';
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
    const maximumBounces = checkedProbeBounceCount(options.maximumBounces);
    const baseProxy = buildTriangleProxy(snapshot);
    let proxyMs = workerNow() - start;
    report('placement', 0);
    const placementStart = workerNow();
    const { positions, stats } = options.probePositions
        ? reuseProbePlacement(options.probePositions, options.probePlacementStats, placement)
        : learnProbePlacement(baseProxy, placement, (scene, points, count) => samplePilotField(scene, points, count, maximumBounces), report);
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

const emptyReceiverStatistics = { probeCount: 0, raysPerProbe: 0, maximumBounces: 0, pathVertices: 0 };
const geometrySessions = new Map();
const sessionScenes = new Map();
const mainGeometryJobs = [];
const localGeometryJobs = [];
const pausedGeometryJobs = [];
const refinementGeometryJobs = [];
const awaitFirstBounceDraw = Symbol('await-first-bounce-draw');
const geometrySliceMs = 6;
const geometryProgressMs = 250;
let lastGeometryProgress = 0;
let geometryScheduled = false;
let consecutivePrimarySlices = 0;
let preferRefinement = true;

function scheduleGeometry(postMessage, useWorkerTimer = false) {
    if (geometryScheduled || (!mainGeometryJobs.length && !localGeometryJobs.length && !refinementGeometryJobs.length)) return;
    geometryScheduled = true;
    if (useWorkerTimer) setTimeout(() => runGeometrySlice(postMessage, true), 0);
    else postMessage({ probeGeometrySlice: true });
}

function runGeometrySlice(postMessage, useWorkerTimer = false, initialSlice = false) {
    // An arriving primary request grants its first slice directly. Do not consume
    // an outstanding host timer permit: it still belongs to the next slice.
    if (!initialSlice) {
        if (!geometryScheduled) return;
        geometryScheduled = false;
    }
    const local = localGeometryJobs.length > 0;
    const refining = refinementGeometryJobs.length > 0;
    const primary = mainGeometryJobs.length > 0 && ((!local && (useWorkerTimer || !refining)) || consecutivePrimarySlices < 3);
    const secondary = local && (!refining || !preferRefinement) ? localGeometryJobs : refinementGeometryJobs;
    if (!primary && local && refining) preferRefinement = !preferRefinement;
    const queue = primary ? mainGeometryJobs : secondary;
    const job = queue[0];
    if (!job) return;
    consecutivePrimarySlices = primary ? Math.min(3, consecutivePrimarySlices + 1) : 0;
    const deadline = Date.now() + geometrySliceMs;
    let step;
    do {
        step = job.steps.next();
    } while (!step.done && step.value !== awaitFirstBounceDraw && Date.now() < deadline);
    if (step.value === awaitFirstBounceDraw) {
        queue.shift();
        pausedGeometryJobs.push(job);
    } else if (step.done || queue === localGeometryJobs) {
        queue.shift();
        if (!step.done) {
            // Box and planar solvers own separate sessions. Let each advance
            // without reordering two requests that mutate the same session.
            const following = queue.filter((entry) => entry.session === job.session);
            for (let i = queue.length - 1; i >= 0; --i) {
                if (queue[i].session === job.session) queue.splice(i, 1);
            }
            queue.push(job, ...following);
        }
    }
    const now = Date.now();
    if (now - lastGeometryProgress >= geometryProgressMs) {
        lastGeometryProgress = now;
        for (const waiting of mainGeometryJobs) waiting.reportProgress();
        for (const waiting of localGeometryJobs) waiting.reportProgress();
        for (const waiting of refinementGeometryJobs) waiting.reportProgress();
    }
    scheduleGeometry(postMessage, useWorkerTimer);
}

function isLocalGeometryRequest(type) {
    return type === 'geometry-guide-prepare-planar' || type === 'geometry-guide-evaluate-planar'
        || type === 'geometry-guide-prepare-receivers' || type === 'geometry-guide-evaluate-receivers';
}

function decodeSnapshot(snapshot, packaged) {
    return packaged ? {
        positions: new Float32Array(snapshot.positions),
        albedos: new Float32Array(snapshot.albedos),
        twoSided: new Uint8Array(snapshot.twoSided),
        lightDomain: snapshot.lightDomain,
    } : snapshot;
}

function sameSnapshotBytes(a, b) {
    if (a?.byteLength !== b?.byteLength) return false;
    if (!a || !b) return a === b;
    const first = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const second = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < first.length; ++i) {
        if (first[i] !== second[i]) return false;
    }
    return true;
}

function prepareSceneProxy(data, session) {
    const snapshot = decodeSnapshot(data.snapshot, data.packaged);
    const providedCache = data.surfaceCache instanceof ArrayBuffer;
    // Reuse only exactly matching captures. Materials affect reflection and the
    // light domain affects the ray bias. Each session still owns its path state.
    const { lightDomain } = snapshot;
    let shared;
    for (const prepared of providedCache || !session ? [] : sessionScenes.values()) {
        if (data.surfaceCache === null && prepared.surfaceCache) continue;
        const previous = prepared.snapshot;
        if (lightDomain?.min?.length === 3 && lightDomain?.max?.length === 3
            && lightDomain.min.every((value, i) => value === previous.lightDomain.min[i])
            && lightDomain.max.every((value, i) => value === previous.lightDomain.max[i])
            && sameSnapshotBytes(previous.positions, snapshot.positions)
            && sameSnapshotBytes(previous.albedos, snapshot.albedos)
            && sameSnapshotBytes(previous.twoSided, snapshot.twoSided)) {
            shared = prepared;
            if (prepared.surfaceCache) break;
        }
    }
    if (shared) {
        sessionScenes.set(session, shared);
        return shared;
    }
    // Packaged logical sessions share this proxy. Keep one index for all its solvers.
    // Independently spawned browser Workers never need each other's paths.
    const runtimePaths = session || data.packaged ? 'all' : (data.options?.runtimePaths ?? data.runtimePaths ?? 'all');
    const surfaceCache = providedCache ? decodeGeometrySurfaceCache(data.surfaceCache, snapshot, { runtimePaths }) : null;
    const proxy = buildTriangleProxy(snapshot, { surfaceCache });
    const prepared = { snapshot, proxy, surfaceCache };
    if (session) sessionScenes.set(session, prepared);
    return prepared;
}

function bakeSurfaceCache(data, postMessage) {
    try {
        const snapshot = decodeSnapshot(data.snapshot, data.packaged);
        const surfaceCache = decodeGeometrySurfaceCache(data.surfaceCache, snapshot) ?? createGeometrySurfaceCache(snapshot);
        if (!surfaceCache) throw new RangeError('Geometry surface cache exceeds its scene budget.');
        const { positions, sites, fineRayCount } = data;
        const maximumBounces = checkedProbeBounceCount(data.maximumBounces);
        surfaceCache.retainLayout(positions, sites, fineRayCount, maximumBounces);
        const proxy = buildTriangleProxy(snapshot, { surfaceCache });
        const missingProbes = positions.filter(point => !surfaceCache.findProbe(point, defaultProbeRayCount, maximumBounces));
        if (missingProbes.length) createProbeGeometryGuideFromProxy(proxy, missingProbes, { maximumBounces });
        const receivers = createReceiverGeometryFromProxy(proxy, maximumBounces);
        const missingBoxes = sites.boxes.filter(point => !surfaceCache.findProbe(point, boxReceiverRayCount, maximumBounces));
        for (let first = 0; first < missingBoxes.length; first += 120) {
            finishGeometryWork(receivers.createReceiverGuideSteps(missingBoxes.slice(first, first + 120)));
        }
        // Seed the lower-cost coverage before allocating the detailed rays.
        for (const [points, rays] of [[sites.coarse, coarsePlanarRayCount], [sites.fine, fineRayCount]]) {
            const missing = points.filter(point => !surfaceCache.findPlanar(point, rays, planarBounceCount(maximumBounces)));
            for (let first = 0; first < missing.length; first += 768) {
                receivers.planarGuide.prepare(missing.slice(first, first + 768), rays);
            }
        }
        const cache = encodeGeometrySurfaceCache(surfaceCache);
        postMessage({ type: 'geometry-guide-surface-cache-ready', id: data.id, cache, statistics: surfaceCache.statistics }, cache ? [cache] : []);
    } catch (error) {
        postMessage({ type: 'geometry-guide-error', id: data.id, message: error instanceof Error ? error.message : String(error) });
    }
}

function attachReceiverVisibility(reply, occluders, visibility, packaged) {
    if (occluders) {
        const { bounds, links, triangles, surfaceBias } = occluders;
        reply.occluders = packaged
            ? { bounds: bounds.buffer, links: links.buffer, triangles: triangles.buffer, surfaceBias } : occluders;
        return [bounds.buffer, links.buffer, triangles.buffer];
    }
    if (visibility) {
        reply.visibility = packaged ? { ...visibility, depths: visibility.depths.buffer } : visibility;
        return [visibility.depths.buffer];
    }
    return [];
}

function prepareProbeOcclusion(data, postMessage) {
    try {
        const { positions, receiverDistance, packaged } = data;
        if (!Array.isArray(positions) || !positions.length || positions.length > 128
            || !positions.every(point => Array.isArray(point) && point.length === 3 && point.every(Number.isFinite))) {
            throw new RangeError('Probe occlusion requires 1–128 finite world positions.');
        }
        if (!Number.isFinite(receiverDistance) || receiverDistance <= 0) throw new RangeError('Invalid probe occlusion distance.');
        const snapshot = decodeSnapshot(data.snapshot, packaged);
        const surfaceCache = data.surfaceCache instanceof ArrayBuffer
            ? decodeGeometrySurfaceCache(data.surfaceCache, snapshot, { occlusionOnly: true }) : null;
        const proxy = buildTriangleProxy(snapshot, { occlusionOnly: true, surfaceCache });
        const occluders = proxy.packReceiverOccluders();
        const visibility = occluders ? undefined : bakeProbeDepthVisibilityFromProxy(proxy, positions, receiverDistance);
        const reply = { type: 'geometry-guide-occlusion-ready', id: data.id };
        if (surfaceCache) reply.surfaceCache = surfaceCache.statistics;
        const transfer = attachReceiverVisibility(reply, occluders, visibility, packaged);
        postMessage(reply, transfer);
    } catch (error) {
        postMessage({ type: 'geometry-guide-error', id: data.id, message: error instanceof Error ? error.message : String(error) });
    }
}

function createGeometrySession(session) {
    let geometryGuide;
    let makeReceiverGuide;
    let receiverGuide;
    let receiverPositions;
    let planarGuide;
    let pointDepth;
    let receiverCache;

    function initializeReceiverScene(scene) {
        makeReceiverGuide = scene.createReceiverGuideSteps;
        planarGuide = scene.planarGuide;
        pointDepth = scene.pointDepth;
        receiverGuide = undefined;
        receiverPositions = undefined;
    }

    return function* handleGeometry(data, postMessage) {
        try {
            if (data.type === 'geometry-guide-init') {
                const { proxy, surfaceCache } = prepareSceneProxy(data, session);
                receiverCache = surfaceCache;
                const { placement, spotRays } = data.options ?? {};
                const maximumBounces = checkedProbeBounceCount(data.options?.maximumBounces);
                if (!data.positions && !placement) throw new Error('Geometry probe positions or a placement volume are required.');
                const positions = data.positions ?? learnProbePlacement(proxy, placement,
                    (scene, points, count) => samplePilotField(scene, points, count, maximumBounces)).positions;
                geometryGuide = yield* createProbeGeometryGuideSteps(proxy, positions, { spotRays, maximumBounces });
                initializeReceiverScene(geometryGuide);
                const packedGeometry = data.gpuData ? geometryGuide.receiverOccluders(true) : undefined;
                const occluders = data.receiverDistance === undefined ? undefined : packedGeometry ?? geometryGuide.receiverOccluders();
                const visibility = occluders || data.receiverDistance === undefined ? undefined : geometryGuide.receiverVisibility(data.receiverDistance);
                const statistics = surfaceCache ? { ...geometryGuide.statistics, surfaceCache: surfaceCache.statistics } : geometryGuide.statistics;
                const reply = { type: 'geometry-guide-ready', id: data.id, positions, statistics };
                if (data.packaged) reply.deferredBounces = true;
                const transfer = attachReceiverVisibility(reply, occluders, visibility, data.packaged);
                if (packedGeometry?.materials) {
                    const { bounds, links, triangles, materials, surfaceBias } = packedGeometry;
                    const { paths, offsets, weights, positions: probePositions, raysPerProbe, spotRays: coneRays } = geometryGuide.packGPUPaths();
                    reply.gpuData = {
                        paths: paths.buffer, offsets: offsets.buffer, weights: weights.buffer, positions: probePositions.buffer,
                        bounds: bounds.buffer, links: links.buffer, triangles: triangles.buffer, materials: materials.buffer,
                        surfaceBias, raysPerProbe, spotRays: coneRays,
                    };
                    transfer.push(paths.buffer, offsets.buffer, weights.buffer, probePositions.buffer, materials.buffer);
                    if (!occluders) transfer.push(bounds.buffer, links.buffer, triangles.buffer);
                }
                postMessage(reply, transfer);
            } else if (data.type === 'geometry-guide-init-receiver-scene') {
                const { proxy, surfaceCache } = prepareSceneProxy(data, session);
                receiverCache = surfaceCache;
                initializeReceiverScene(createReceiverGeometryFromProxy(proxy, data.maximumBounces));
                postMessage({ type: 'geometry-guide-receivers-ready', id: data.id, statistics: emptyReceiverStatistics });
            } else if (data.type === 'geometry-guide-point-depth') {
                if (!pointDepth) throw new Error('Point depth requires an initialized geometry scene.');
                const { position, range, resolution } = data;
                const depth = pointDepth(position, range, resolution);
                postMessage({ type: 'geometry-guide-point-depth-result', id: data.id, resolution, depth: data.packaged ? depth.buffer : depth }, [depth.buffer]);
            } else if (data.type === 'geometry-guide-prepare-planar') {
                if (!planarGuide) throw new Error('Geometry-guided planar receivers require an initialized scene.');
                const hitsBefore = receiverCache?.statistics.planarHits;
                const statistics = yield* planarGuide.prepareSteps(data.sites, data.raysPerSite);
                const surfaceCacheHits = receiverCache ? receiverCache.statistics.planarHits - hitsBefore : 0;
                postMessage({ type: 'geometry-guide-planar-ready', id: data.id, ...statistics, surfaceCacheHits });
            } else if (data.type === 'geometry-guide-prepare-receivers') {
                if (!makeReceiverGuide || !Array.isArray(data.positions)) {
                    throw new Error('Geometry-guided receivers require an initialized scene and an ordered receiver batch.');
                }
                const { positions } = data;
                const unchanged = receiverPositions?.length === positions.length
                    && positions.every((point, i) => point?.length === 3 && receiverPositions[i].every((v, j) => v === point[j]));
                const hitsBefore = receiverCache?.statistics.probeHits;
                if (!unchanged) {
                    receiverGuide = positions.length ? yield* makeReceiverGuide(positions) : undefined;
                    receiverPositions = positions;
                }
                const statistics = receiverGuide?.statistics ?? emptyReceiverStatistics;
                const surfaceCacheHits = receiverCache ? receiverCache.statistics.probeHits - hitsBefore : 0;
                postMessage({ type: 'geometry-guide-receivers-ready', id: data.id, statistics, surfaceCacheHits });
            } else {
                const planar = data.type === 'geometry-guide-evaluate-planar';
                const local = planar || data.type === 'geometry-guide-evaluate-receivers';
                const guide = planar ? planarGuide : local ? receiverGuide : geometryGuide;
                if (!guide || !Array.isArray(data.poses) || !data.poses.length || data.poses.length > (local ? 4 : 64)) {
                    throw new Error('Geometry-guided probe evaluation requires an initialized field and a bounded batch.');
                }
                const values = [];
                const progressive = !local && data.cooperative === true && data.progressive === true && data.poses.length === 1;
                for (const { input, kind, range, aperture, prediction, confidence } of data.poses) {
                    const predicted = !local && prediction && (data.packaged ? new Float32Array(prediction) : prediction);
                    const evaluation = guide.evaluateSteps(input, kind, range, undefined, progressive, data.previewSpotRays, aperture);
                    for (let step = evaluation.next(); ; step = evaluation.next()) {
                        if (!step.done && (!progressive || !(step.value instanceof Float32Array))) {
                            yield;
                            continue;
                        }
                        // Same correction for an early first bounce and the final field.
                        const result = predicted ? constrainProbePrediction(predicted, step.value, undefined, confidence) : step.value;
                        if (step.done) {
                            values.push(result);
                            break;
                        }
                        postMessage({ type: 'geometry-guide-first-bounce', id: data.id,
                            values: [data.packaged ? result.buffer : result] }, [result.buffer]);
                        yield awaitFirstBounceDraw;
                    }
                }
                const buffers = values.map(value => value.buffer);
                postMessage({ type: 'geometry-guide-result', id: data.id, values: data.packaged ? buffers : values }, buffers);
            }
        } catch (error) {
            postMessage({ type: 'geometry-guide-error', id: data.id, message: error instanceof Error ? error.message : String(error) });
        }
    };
}

function receive(data, postMessage, session = 0, useWorkerTimer = false) {
    if (data?.type === 'geometry-guide-decode-receiver-cache') {
        const { source } = data;
        const maximumBytes = 8 * 1024 * 1024;
        let payload;
        if (source instanceof ArrayBuffer && source.byteLength >= 12 && source.byteLength <= maximumBytes) {
            const header = new DataView(source);
            if (header.getUint32(0, true) === 0x5253504e && header.getUint32(4, true) === compressedSurfaceCacheRevision) {
                payload = decompressGeometrySurfaceCachePayload(source, 44, maximumBytes) ?? undefined;
            }
        }
        postMessage({ type: 'geometry-guide-receiver-cache-decoded', id: data.id, payload }, payload ? [payload] : []);
        return;
    }
    if (data?.type === 'geometry-guide-continue-bounces') {
        if (data.resume === false && data.interrupt === true) {
            // A Worker message can interrupt a deferred job between any two slices.
            for (const queue of [pausedGeometryJobs, mainGeometryJobs, refinementGeometryJobs]) {
                const index = queue.findIndex(job => job.deferRefinement && job.session === session && job.id === data.id);
                if (index < 0) continue;
                queue.splice(index, 1);
                postMessage({ type: 'geometry-guide-cancelled', id: data.id });
                break;
            }
            return;
        }
        const index = pausedGeometryJobs.findIndex(job => job.session === session && job.id === data.id);
        if (index >= 0) {
            const [job] = pausedGeometryJobs.splice(index, 1);
            if (data.resume) {
                const queue = job.deferRefinement ? refinementGeometryJobs : mainGeometryJobs;
                queue.push(job);
            } else postMessage({ type: 'geometry-guide-cancelled', id: data.id });
        }
        return;
    }
    if (data?.type === 'geometry-guide-bake-surface-cache') {
        bakeSurfaceCache(data, postMessage);
        return;
    }
    if (data?.type === 'geometry-guide-prepare-occlusion') {
        prepareProbeOcclusion(data, postMessage);
        return;
    }
    if (typeof data?.type === 'string' && data.type.startsWith('geometry-guide-')) {
        let guide = geometrySessions.get(session);
        if (!guide) {
            guide = createGeometrySession(session);
            geometrySessions.set(session, guide);
        }
        const steps = guide(data, postMessage);
        const local = isLocalGeometryRequest(data.type);
        const progressive = data.cooperative === true && data.progressive === true;
        if ((session && (local || data.cooperative === true)) || progressive) {
            const queue = local ? localGeometryJobs : mainGeometryJobs;
            queue.push({
                session,
                id: data.id,
                steps,
                deferRefinement: progressive
                    && data.type === 'geometry-guide-evaluate' && data.deferRefinement === true,
                reportProgress: () => postMessage({ type: 'geometry-guide-progress', id: data.id }),
            });
        } else finishGeometryWork(steps);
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

function receiveMessage(data, postMessage, useWorkerTimer = false) {
    const { probeSession, payload, release } = data ?? {};
    if (!Number.isSafeInteger(probeSession) || probeSession < 1) {
        if (data?.probeGeometrySlice === true) runGeometrySlice(postMessage);
        else {
            receive(data, postMessage, 0, useWorkerTimer);
            if (useWorkerTimer) scheduleGeometry(postMessage, true);
        }
        return;
    }
    if (release) {
        geometrySessions.delete(probeSession);
        sessionScenes.delete(probeSession);
        for (const queue of [mainGeometryJobs, localGeometryJobs, pausedGeometryJobs, refinementGeometryJobs]) {
            for (let i = queue.length - 1; i >= 0; --i) {
                if (queue[i].session === probeSession) queue.splice(i, 1);
            }
        }
        return;
    }
    receive(payload, (result, transfer) => postMessage({ probeSession, payload: result }, transfer), probeSession);
    if (payload?.type === 'geometry-guide-evaluate' && payload.cooperative && mainGeometryJobs.length === 1
        && (consecutivePrimarySlices < 3 || (!localGeometryJobs.length && !refinementGeometryJobs.length))) {
        // An idle WeChat Worker can answer short requests without a round trip
        // through a main-thread timer. Longer solves still yield every slice.
        runGeometrySlice(postMessage, useWorkerTimer, true);
    } else scheduleGeometry(postMessage, useWorkerTimer);
}

if (typeof worker !== 'undefined' && worker && typeof worker.onMessage === 'function') {
    // Avoid a main-thread frame and host timer round trip per slice on hosts
    // with Worker timers. Legacy Worker runtimes still use probeGeometrySlice.
    worker.onMessage((data) => receiveMessage(data, (message) => worker.postMessage(message), typeof setTimeout === 'function'));
} else if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
    self.addEventListener('message', ({ data }) => receiveMessage(data, (message, transfer) => self.postMessage(message, transfer ?? []), true));
}
