import { buildOcclusionProxy, surfaceBiasForDiagonal } from '../../../gi/geometry/triangle-proxy.mjs';
import { bakePointDepthSteps } from '../../../gi/visibility/probe-visibility-bake.mjs';
import { decodeSnapshot, installProbeTransport } from '../../../gi/light-probe/neural/worker-occlusion.mjs';

// Adjacent identical faces cannot change opaque depth, but coincident bounds defeat
// BVH pruning. Compare once at capture without a hash table or a second vertex buffer.
// Never merge across a visibility run, even when the vertex data matches exactly.
function distinctCasters(positions, layers) {
    let run = 0;
    return (triangle) => {
        if (layers && triangle === layers[run]) {
            run += 3;
            return true;
        }
        if (!triangle) return true;
        const end = triangle * 9;
        for (let i = end - 9; i < end; ++i) {
            if (positions[i] !== positions[i + 9]) return true;
        }
        return false;
    };
}

// All lamps query the same tree. Allocate at most one scratch byte per triangle,
// only when a lamp sees some but not all layers. Only the head of the FIFO may use this scratch space.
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

function* trace(scene, request) {
    const { position, range, resolution, initialRange } = request;
    // Keep the original per-light ray bias even if another lamp populated the shared BVH.
    const bias = initialRange > 0 ? surfaceBiasForDiagonal(Math.hypot(initialRange, initialRange, initialRange) * 2) : undefined;
    const excluded = excludedCasters(scene, request.visibility);
    if (excluded === null) return null;
    return yield* bakePointDepthSteps(scene.proxy, position, range, resolution, bias, excluded);
}

// Keep per-light replies in FIFO order. Only packaged sessions share their
// Worker with probe updates, so dedicated Workers can finish without host ticks.
export function installPointShadowTransport(receive, extension) {
    const scenes = new Map();
    const jobs = [];
    let waiting = false;
    function run(postMessage, timed) {
        waiting = false;
        const deadline = Date.now() + 5;
        while (jobs.length) {
            const job = jobs[0];
            // Old engines expect exactly one reply and may not handle host permits.
            const { id, resolution, packaged, cooperative } = job.request;
            let now;
            try {
                const step = job.steps.next();
                if (step.done) {
                    const depth = step.value;
                    const result = { type: 'geometry-guide-point-depth-result', id, resolution };
                    if (!depth) job.send({ ...result, noCasters: true });
                    else job.send({ ...result, depth: packaged ? depth.buffer : depth }, [depth.buffer]);
                    jobs.shift();
                } else if (cooperative) {
                    now = Date.now();
                    if (now - job.progress >= 250) {
                        job.progress = now;
                        job.send({ type: 'geometry-guide-progress', id });
                    }
                }
            } catch (error) {
                jobs.shift();
                job.send({ type: 'geometry-guide-error', id, message: String(error.message ?? error) });
            }
            if (cooperative && job.session && jobs.length && (now ?? Date.now()) >= deadline) {
                waiting = true;
                if (timed) setTimeout(() => run(postMessage, timed), 0);
                else postMessage({ probeGeometrySlice: true });
                return;
            }
        }
    }

    installProbeTransport((data, postMessage, timed) => {
        const { probeSession, payload, release } = data ?? {};
        const scoped = Number.isSafeInteger(probeSession) && probeSession > 0;
        const session = scoped ? probeSession : 0;
        const request = scoped ? payload : data;
        const init = request?.type === 'geometry-guide-init-receiver-scene' && request.pointShadow;
        if ((init || (scoped && release)) && scenes.delete(session)) {
            for (let i = jobs.length - 1; i >= 0; --i) {
                if (jobs[i].session === session) jobs.splice(i, 1);
            }
            if (release) return;
        }
        if (!init && request?.type !== 'geometry-guide-point-depth') {
            receive?.(data, postMessage, timed, extension);
            // Without timers, the host may coalesce our permit with a probe permit.
            if (data?.probeGeometrySlice && waiting && !timed) run(postMessage, timed);
            return;
        }
        const { id, packaged } = request;
        const send = (result, transfer) => postMessage(scoped ? { probeSession, payload: result } : result, transfer);
        try {
            if (init) {
                const snapshot = decodeSnapshot(request.snapshot, packaged);
                const proxy = buildOcclusionProxy(snapshot, {
                    includeTriangle: distinctCasters(snapshot.positions, request.casterLayers),
                });
                scenes.set(session, { proxy, layers: request.casterLayers });
                send({ type: 'geometry-guide-receivers-ready', id, casterLayers: true, statistics: { probeCount: 0 } });
                return;
            }
            const scene = scenes.get(session);
            if (!scene) throw new Error('Point depth requires an initialized shadow scene.');
            jobs.push({ session, request, send, steps: trace(scene, request), progress: Date.now() });
            if (!waiting) run(postMessage, timed);
        } catch (error) {
            send({ type: 'geometry-guide-error', id, message: error instanceof Error ? error.message : String(error) });
        }
    });
}
