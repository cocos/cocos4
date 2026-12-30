import { buildOcclusionProxy, surfaceBiasForDiagonal } from '../../../gi/geometry/triangle-proxy.mjs';
import { bakePointDepthFromProxy } from '../../../gi/visibility/probe-visibility-bake.mjs';
import { decodeSnapshot, installProbeTransport } from '../../../gi/light-probe/neural/worker-occlusion.mjs';

// The browser creates a dedicated shadow Worker. In packaged games intercept only
// the shadow session and forward all other messages to the selected probe Worker.
export function installPointShadowTransport(receive, extension) {
    const scenes = new Map();
    installProbeTransport((data, postMessage, timed) => {
        const { probeSession, payload, release } = data ?? {};
        const scoped = Number.isSafeInteger(probeSession) && probeSession > 0;
        const session = scoped ? probeSession : 0;
        const request = scoped ? payload : data;
        if (scoped && release && scenes.delete(session)) return;
        const init = request?.type === 'geometry-guide-init-receiver-scene' && request.pointShadow;
        if (!init && request?.type !== 'geometry-guide-point-depth') {
            receive?.(data, postMessage, timed, extension);
            return;
        }
        const { id, packaged } = request;
        const send = (result, transfer) => postMessage(scoped ? { probeSession, payload: result } : result, transfer);
        try {
            if (init) {
                scenes.delete(session);
                scenes.set(session, buildOcclusionProxy(decodeSnapshot(request.snapshot, packaged)));
                send({ type: 'geometry-guide-receivers-ready', id, statistics: { probeCount: 0 } });
                return;
            }
            const proxy = scenes.get(session);
            if (!proxy) throw new Error('Point depth requires an initialized shadow scene.');
            const { position, range, resolution, initialRange } = request;
            // Keep the original per-light ray bias even if another lamp populated the shared BVH.
            const bias = initialRange > 0 ? surfaceBiasForDiagonal(Math.hypot(initialRange, initialRange, initialRange) * 2) : undefined;
            const depth = bakePointDepthFromProxy(proxy, position, range, resolution, bias);
            send({ type: 'geometry-guide-point-depth-result', id, resolution, depth: packaged ? depth.buffer : depth }, [depth.buffer]);
        } catch (error) {
            send({ type: 'geometry-guide-error', id, message: error instanceof Error ? error.message : String(error) });
        }
    });
}
