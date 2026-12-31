import { finishGeometryWork } from '../../transport/geometry-guide.mjs';
import { emitterRadius as radius } from '../../transport/settings.mjs';
import { cosineBandGain, probeStride } from '../../math/irradiance.mjs';
import { predictLocalTransport } from './local-transport-worker.mjs';
import { fitLocalReadoutSteps } from './fit-local-transport.mjs';

const offsets = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

function admissible(proxy, point) {
    const { min, max } = proxy.lightDomain;
    return point.every((x, i) => x >= min[i] && x <= max[i]) && !proxy.nearSurface(point, proxy.surfaceBias * 16);
}

// Trace from inside the volume. Sampling triangle centres directly can put
// lights on the wrong side of a wall, inside solid geometry or outside the domain.
function nearSurfacePose(proxy, pose, index) {
    for (let k = 0; k < offsets.length; ++k) {
        const axis = offsets[(index + k) % offsets.length];
        const hit = proxy.firstSurfaceHit(pose, axis);
        if (!hit?.albedo) continue;
        const distance = radius * (0.5 + (index * 0.61803398875 % 1) * 1.5);
        if (hit.distance <= distance) continue;
        const p = axis.map((v, i) => pose[i] + v * (hit.distance - distance));
        if (!admissible(proxy, p)) continue;
        if (pose.length === 3) return p;
        const forward = axis.map((v, i) => v + 0.5 * pose[i + 3]);
        const length = Math.hypot(...forward);
        return [...p, ...forward.map(x => x / length), pose[6], pose[7]];
    }
    return null;
}

function neighbours(proxy, pose, random) {
    const direction = pose.length === 8 ? pose.slice(3, 6) : null;
    const distance = direction ? proxy.firstHitDistance(pose, direction, Infinity) : proxy.surfaceDistance(pose, radius * 4);
    const step = Math.max(radius * 0.35, Math.min(radius * 2, distance * 0.45));
    for (let retry = 0; retry < 6; ++retry) {
        const p = pose.slice(0, 3).map(v => v + (2 * random() - 1) * step);
        if (!admissible(proxy, p) || proxy.occluded(pose, p)) continue;
        if (!direction) return p;
        const jitter = Math.min(0.35, Math.sqrt(1 - pose[6]) * 0.4);
        const forward = direction.map(x => x + (2 * random() - 1) * jitter);
        const length = Math.hypot(...forward);
        return [...p, ...forward.map(x => x / length), pose[6], pose[7]];
    }
    return null;
}

// Score a provisional fit on training rows only. Sum the squared cosine-
// convolved SH residual, which measures diffuse error over all normals.
// The floor avoids spending the budget on near-black Monte Carlo noise.
function* rankResiduals(weights, probeCount, poses, targets, rows) {
    const pilot = { weights: weights.slice(), probeCount, training: { spotQuadrature: 1, planeVisibility: 1 } };
    yield* fitLocalReadoutSteps(pilot.weights, poses, targets, rows, probeCount, 1, () => {}, 0);
    const candidates = [];
    let energy = 0;
    for (const row of rows) {
        yield;
        const pose = poses[row];
        const prediction = predictLocalTransport(pilot, pose);
        let reference = 0;
        let error = 0;
        for (let i = 0; i < prediction.length; ++i) {
            const gain = cosineBandGain[Math.floor(i % probeStride / 3)];
            const target = targets[row * prediction.length + i];
            reference += (target * gain) ** 2;
            error += ((prediction[i] - target) * gain) ** 2;
        }
        energy += reference;
        candidates.push({ pose, reference, error });
    }
    const floor = Math.max(1e-20, 0.05 * energy / rows.length);
    const ranked = candidates.filter(c => c.error > 0.2 ** 2 * (c.reference + floor));
    // Prioritize absolute energy as well as relative error. A fully occluded
    // pose with false incoming light must remain eligible.
    for (const c of ranked) c.score = c.error / Math.sqrt(c.reference + floor);
    return ranked.sort((a, b) => b.score - a.score);
}

// Keep the original bounds, calibration and test poses. Reserve the tail of
// the authored budget for a near-surface sweep and a second, error-driven
// pass. Cold and cached training therefore use exactly the same rows.
export function sampleLocalTransport(proxy, weights, probeCount, poses, count, calibration, random, trace) {
    return finishGeometryWork(sampleLocalTransportSteps(proxy, weights, probeCount, poses, count, calibration, random,
        function* (batch, start) { return trace(batch, start); }));
}

export function* sampleLocalTransportSteps(proxy, weights, probeCount, poses, count, calibration, random, trace) {
    const batch = Math.min(96, Math.floor(count / 8));
    const first = count - batch;
    const keys = new Set(poses.map(p => p.join(',')));
    const replace = (i, pose) => {
        if (!pose || keys.has(pose.join(','))) return false;
        keys.add(pose.join(','));
        poses[i] = pose;
        return true;
    };
    let surfaceSamples = 0;
    for (let i = 0; i < batch; ++i) {
        const row = first - batch + i;
        if (replace(row, nearSurfacePose(proxy, poses[row], i))) ++surfaceSamples;
    }
    const prefix = yield* trace(poses.slice(0, first), 0);
    const rows = [];
    for (let i = 0; i < first; ++i) if (i < 32 || i >= 32 + calibration) rows.push(i);
    const ranked = yield* rankResiduals(weights, probeCount, poses, prefix, rows);
    let refinedSamples = 0;
    for (let i = 0; i < Math.min(batch, ranked.length * 3); ++i) {
        const candidate = ranked[i % ranked.length];
        if (replace(first + refinedSamples, neighbours(proxy, candidate.pose, random))) ++refinedSamples;
    }
    // Keep replay and manual appends on one contiguous tail even when
    // only a few rows needed extra observations.
    if (refinedSamples && refinedSamples < batch) {
        const refined = poses.splice(first, refinedSamples);
        poses.splice(count - refinedSamples, 0, ...refined);
    }
    const targets = new Float32Array(poses.length * probeCount * probeStride);
    targets.set(prefix);
    targets.set(yield* trace(poses.slice(first), first), prefix.length);
    const sampling = { adaptiveSampling: true, sampleBudget: count, surfaceSamples, refinedSamples, highErrorPoses: ranked.length };
    return { samples: poses, targets, trainingCount: count, sampling };
}
