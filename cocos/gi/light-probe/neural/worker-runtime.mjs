import { equalBytes } from '../../cache/codec/bytes.mjs';
import { decodeReceiverCache } from '../../cache/receiver/decode.mjs';
import { buildTriangleProxy } from '../../geometry/triangle-proxy.mjs';
import {
    createProbeGeometryGuideFromProxy, createProbeGeometryGuideSteps,
    createReceiverGeometryFromProxy, finishGeometryWork,
} from '../../transport/geometry-guide.mjs';
import {
    boxReceiverRayCount, coarsePlanarRayCount, checkedProbeBounceCount, defaultProbeRayCount, planarBounceCount,
} from '../../transport/settings.mjs';
import { createGeometrySurfaceCache, decodeGeometrySurfaceCache, encodeGeometrySurfaceCache } from '../../cache/surface/geometry-surface-cache.mjs';
import { learnProbePlacement } from '../placement/adaptive.mjs';
import { bakeProbeDepthVisibility, bakeProbeDepthVisibilityFromProxy } from '../../visibility/probe-visibility-bake.mjs';
// Geometry volumes still need the same deterministic pilot samples for
// adaptive probe placement. Rollup can drop all model fitting paths.
import { samplePilotField } from './train.mjs';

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

export function decodeSnapshot(snapshot, packaged) {
    return packaged ? {
        positions: new Float32Array(snapshot.positions),
        albedos: new Float32Array(snapshot.albedos),
        twoSided: new Uint8Array(snapshot.twoSided),
        lightDomain: snapshot.lightDomain,
    } : snapshot;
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
            && equalBytes(previous.positions, snapshot.positions)
            && equalBytes(previous.albedos, snapshot.albedos)
            && equalBytes(previous.twoSided, snapshot.twoSided)) {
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
                const occluders = data.receiverDistance === undefined ? undefined : geometryGuide.receiverOccluders();
                const visibility = occluders || data.receiverDistance === undefined ? undefined : geometryGuide.receiverVisibility(data.receiverDistance);
                const statistics = surfaceCache ? { ...geometryGuide.statistics, surfaceCache: surfaceCache.statistics } : geometryGuide.statistics;
                const reply = { type: 'geometry-guide-ready', id: data.id, positions, statistics };
                if (data.packaged) reply.deferredBounces = true;
                const transfer = attachReceiverVisibility(reply, occluders, visibility, data.packaged);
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
                for (const { input, kind, range, aperture } of data.poses) {
                    const evaluation = guide.evaluateSteps(input, kind, range, undefined, progressive, data.previewSpotRays, aperture);
                    for (let step = evaluation.next(); ; step = evaluation.next()) {
                        if (!step.done && (!progressive || !(step.value instanceof Float32Array))) {
                            yield;
                            continue;
                        }
                        if (step.done) {
                            values.push(step.value);
                            break;
                        }
                        postMessage({ type: 'geometry-guide-first-bounce', id: data.id,
                            values: [data.packaged ? step.value.buffer : step.value] }, [step.value.buffer]);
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

function receive(data, postMessage, session, extension) {
    if (data?.type === 'geometry-guide-decode-receiver-cache') {
        const payload = decodeReceiverCache(data.source);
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
    if (extension) extension(data, postMessage);
    else postMessage({ type: 'error', message: 'Unsupported probe request in the runtime Worker.' });
}

function receiveMessage(data, postMessage, useWorkerTimer, extension) {
    const { probeSession, payload, release } = data ?? {};
    if (!Number.isSafeInteger(probeSession) || probeSession < 1) {
        if (data?.probeGeometrySlice === true) runGeometrySlice(postMessage);
        else {
            receive(data, postMessage, 0, extension);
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
    receive(payload, (result, transfer) => postMessage({ probeSession, payload: result }, transfer), probeSession, extension);
    if (payload?.type === 'geometry-guide-evaluate' && payload.cooperative && mainGeometryJobs.length === 1
        && (consecutivePrimarySlices < 3 || (!localGeometryJobs.length && !refinementGeometryJobs.length))) {
        // An idle WeChat Worker can answer short requests without a round trip
        // through a main-thread timer. Longer solves still yield every slice.
        runGeometrySlice(postMessage, useWorkerTimer, true);
    } else scheduleGeometry(postMessage, useWorkerTimer);
}

// Only the training entry registers a model fitting handler. This keeps both
// platform transports and the shared geometry scheduler identical in each build.
export function installProbeWorker(extension) {
    if (typeof worker !== 'undefined' && worker && typeof worker.onMessage === 'function') {
        // Legacy mini-game Workers use probeGeometrySlice when timers are unavailable.
        const post = (message) => worker.postMessage(message);
        worker.onMessage((data) => receiveMessage(data, post, typeof setTimeout === 'function', extension));
    } else if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
        const post = (message, transfer) => self.postMessage(message, transfer ?? []);
        self.addEventListener('message', ({ data }) => receiveMessage(data, post, true, extension));
    }
}
