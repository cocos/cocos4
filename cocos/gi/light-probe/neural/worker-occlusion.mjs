import { decodeReceiverCache } from '../../cache/receiver/decode.mjs';
import { buildOcclusionProxy } from '../../geometry/triangle-proxy.mjs';
import { decodeOcclusionSurfaceCache } from '../../cache/surface/geometry-surface-cache.mjs';
import { bakeProbeDepthVisibilityFromProxy } from '../../visibility/probe-visibility-bake.mjs';

export function decodeSnapshot(snapshot, packaged) {
    return packaged ? {
        positions: new Float32Array(snapshot.positions),
        albedos: new Float32Array(snapshot.albedos),
        twoSided: new Uint8Array(snapshot.twoSided),
        lightDomain: snapshot.lightDomain,
    } : snapshot;
}

export function attachReceiverVisibility(reply, occluders, visibility, packaged) {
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
            ? decodeOcclusionSurfaceCache(data.surfaceCache, snapshot) : null;
        const proxy = buildOcclusionProxy(snapshot, { surfaceCache });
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

export function handleOcclusionRequest(data, postMessage) {
    if (data?.type === 'geometry-guide-decode-receiver-cache') {
        const payload = decodeReceiverCache(data.source);
        postMessage({ type: 'geometry-guide-receiver-cache-decoded', id: data.id, payload }, payload ? [payload] : []);
        return true;
    }
    if (data?.type === 'geometry-guide-prepare-occlusion') {
        prepareProbeOcclusion(data, postMessage);
        return true;
    }
    if (data?.type === 'bake-probe-visibility') {
        try {
            const visibility = bakeProbeDepthVisibilityFromProxy(buildOcclusionProxy(data.snapshot), data.positions, data.maxDistance);
            postMessage({ type: 'visibility', visibility }, [visibility.depths.buffer]);
        } catch (error) {
            postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
        }
        return true;
    }
    return false;
}

export function installProbeTransport(receiveMessage, extension) {
    if (typeof worker !== 'undefined' && worker && typeof worker.onMessage === 'function') {
        // Legacy mini-game Workers use probeGeometrySlice when timers are unavailable.
        const post = (message) => worker.postMessage(message);
        worker.onMessage((data) => receiveMessage(data, post, typeof setTimeout === 'function', extension));
    } else if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
        const post = (message, transfer) => self.postMessage(message, transfer ?? []);
        self.addEventListener('message', ({ data }) => receiveMessage(data, post, true, extension));
    }
}

// Occlusion is stateless. Preserve the mini-game session envelope without
// creating solver sessions, retaining scene captures or scheduling bounces.
export function installProbeWorker(transport = installProbeTransport) {
    transport((data, postMessage) => {
        const { probeSession, payload, release } = data ?? {};
        const scoped = Number.isSafeInteger(probeSession) && probeSession > 0;
        if (scoped ? release : data?.probeGeometrySlice === true) return;
        const request = scoped ? payload : data;
        const send = scoped ? (result, transfer) => postMessage({ probeSession, payload: result }, transfer) : postMessage;
        if (handleOcclusionRequest(request, send)) return;
        const message = 'Unsupported probe request in the occlusion Worker.';
        if (typeof request?.type === 'string' && request.type.startsWith('geometry-guide-')) {
            send({ type: 'geometry-guide-error', id: request.id, message });
        } else send({ type: 'error', message });
    });
}
