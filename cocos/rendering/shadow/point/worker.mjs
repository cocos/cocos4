import { buildOcclusionProxy, surfaceBiasForDiagonal } from '../../../gi/geometry/triangle-proxy.mjs';
import { bakePointDepthFromProxy } from '../../../gi/visibility/probe-visibility-bake.mjs';
import { decodeSnapshot, installProbeTransport } from '../../../gi/light-probe/neural/worker-occlusion.mjs';

// All lamps query the same tree. Allocate at most one scratch byte per triangle,
// only when a lamp sees some but not all layers. Queries run synchronously in this Worker.
function excludedCasters(scene, visibility) {
    const runs = scene.layers;
    if (!runs?.length || visibility === undefined) return undefined;
    if (scene.visibility === visibility) return scene.excluded;
    let excluded;
    let firstHidden;
    for (let i = 0; i < runs.length; i += 3) {
        const layer = runs[i + 1];
        const hidden = !visibility || ((visibility & layer) !== layer && !(visibility & runs[i + 2]));
        if (i === 0) firstHidden = hidden;
        if (!excluded && hidden !== firstHidden) {
            // The first mixed run determines whether the preceding prefix was visible.
            scene.scratch ??= new Uint8Array(runs[runs.length - 3]);
            excluded = scene.scratch;
            excluded.fill(Number(firstHidden), 0, runs[i - 3]);
        }
        if (excluded) excluded.fill(Number(hidden), runs[i - 3], runs[i]);
    }
    scene.visibility = visibility;
    // Unfiltered fast path for all-visible geometry. Null means this light has no eligible casters.
    scene.excluded = excluded ?? (firstHidden ? null : undefined);
    return scene.excluded;
}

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
                const proxy = buildOcclusionProxy(decodeSnapshot(request.snapshot, packaged));
                scenes.set(session, { proxy, layers: request.casterLayers });
                send({ type: 'geometry-guide-receivers-ready', id, casterLayers: true, statistics: { probeCount: 0 } });
                return;
            }
            const scene = scenes.get(session);
            if (!scene) throw new Error('Point depth requires an initialized shadow scene.');
            const { position, range, resolution, initialRange } = request;
            // Keep the original per-light ray bias even if another lamp populated the shared BVH.
            const bias = initialRange > 0 ? surfaceBiasForDiagonal(Math.hypot(initialRange, initialRange, initialRange) * 2) : undefined;
            const excluded = excludedCasters(scene, request.visibility);
            if (excluded === null) {
                send({ type: 'geometry-guide-point-depth-result', id, resolution, noCasters: true });
                return;
            }
            const depth = bakePointDepthFromProxy(scene.proxy, position, range, resolution, bias, excluded);
            send({ type: 'geometry-guide-point-depth-result', id, resolution, depth: packaged ? depth.buffer : depth }, [depth.buffer]);
        } catch (error) {
            send({ type: 'geometry-guide-error', id, message: error instanceof Error ? error.message : String(error) });
        }
    });
}
