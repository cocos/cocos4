import type { Vec3 } from '../../core';
import type { LightProbesData } from '../light-probe/light-probe';
import type { BakedReceiverLookup } from '../cache/receiver/receiver-visibility-cache';

/**
 * Receiver-to-probe visibility for one fixed probe layout and one static scene.
 * The callback must remain stable until a new visibility query is installed.
 */
export interface RuntimeProbeVisibility {
    (probeIndex: number, receiver: Readonly<Vec3>): boolean;
    readBakedReceiver?: BakedReceiverLookup;
    /** Fraction of opposite short segments blocked at both ends, from static geometry. */
    enclosedFraction?(probeIndex: number, radius: number): number;
    /** Static blockers in normalized coordinates on the receiver plane. */
    getSurfaceBlockers?(
        origin: Readonly<Vec3>, edgeU: Readonly<Vec3>, edgeV: Readonly<Vec3>, maxSegments: number,
    ): readonly number[] | null;
    getSurfaceBlockerSteps?(
        origin: Readonly<Vec3>, edgeU: Readonly<Vec3>, edgeV: Readonly<Vec3>, maxSegments: number,
    ): Generator<void, readonly number[] | null, undefined>;
    /** Row-major blocked-texel bits. Rows hold one word at 32 or two words at 64. */
    getSurfaceProbeMask?(
        origin: Readonly<Vec3>, edgeU: Readonly<Vec3>, edgeV: Readonly<Vec3>, probeIndex: number, resolution?: 32 | 64,
    ): Uint32Array | null;
    getSurfaceProbeMaskSteps?(
        origin: Readonly<Vec3>, edgeU: Readonly<Vec3>, edgeV: Readonly<Vec3>, probeIndex: number, resolution?: 32 | 64,
    ): Generator<void, Uint32Array | null, undefined>;
}

/** Reuse the same deterministic solver in the synchronous Web path. */
export function finishProbeVisibilityWork<T> (work: Generator<void, T, undefined>): T {
    let result = work.next();
    while (!result.done) result = work.next();
    return result.value;
}

export interface RuntimeProbeWeights {
    readonly indices: readonly number[];
    readonly weights: readonly number[];
}

/** Nominal cell width in world units. Degenerate volumes keep the original receiver selection. */
export function nominalProbeSpacing (width: number, height: number, depth: number, count: number): number {
    return width > 0 && height > 0 && depth > 0 && count > 0 ? Math.cbrt(width * height * depth / count) : Infinity;
}

const spacingByTopology = new WeakMap<LightProbesData['tetrahedrons'], number>();

/** Estimate angular uncertainty once per open receiver, independently of lamp positions and SH updates. */
export function surfaceProbeBandwidthLoss (
    data: LightProbesData,
    u: Readonly<Vec3>,
    v: Readonly<Vec3>,
    cells: number,
    weights: readonly (RuntimeProbeWeights | null)[],
): number {
    // At an occlusion boundary a single surviving probe may itself see a very bright
    // patch. Only smooth when the whole interior has independent, visible support.
    // A quarter of a sample is one equal donor in a tetrahedron.
    let support = 1;
    for (let y = 1; y < cells; ++y) {
        for (let x = 1; x < cells; ++x) {
            const sample = weights[y * (cells + 1) + x];
            if (!sample || sample.indices.length < 2) return 0;
            let total = 0;
            let largest = 0;
            for (const weight of sample.weights) {
                total += weight;
                largest = Math.max(largest, weight);
            }
            support = Math.min(support, (total - largest) * 4);
        }
    }
    let spacing = spacingByTopology.get(data.tetrahedrons);
    if (spacing === undefined) {
        let minX = Infinity; let minY = Infinity; let minZ = Infinity;
        let maxX = -Infinity; let maxY = -Infinity; let maxZ = -Infinity;
        for (const { position: p } of data.probes) {
            minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); minZ = Math.min(minZ, p.z);
            maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); maxZ = Math.max(maxZ, p.z);
        }
        spacing = nominalProbeSpacing(maxX - minX, maxY - minY, maxZ - minZ, data.probes.length);
        spacingByTopology.set(data.tetrahedrons, spacing);
    }
    const u2 = u.lengthSqr();
    const v2 = v.lengthSqr();
    const area2 = u2 * v2 - u.dot(v) ** 2;
    if (!(area2 > (2 * spacing) ** 4)) return 0;
    const cell2 = (cells * spacing) ** 2;
    // Keep dense grids unchanged. Ease in as the larger pitch crosses 1.5 to 2 probe spacings.
    const t = Math.min(1, 2 * Math.sqrt(Math.max(u2, v2) / cell2) - 3);
    if (!(t > 0)) return 0;
    // Inside a grid cell each axis has variance pitch²/12. For an unknown incident
    // direction, on average 2/3 of the variance projects onto the tangent plane.
    // Bound the uncertainty to half a probe spacing before angular filtering.
    const variance = Math.min(0.25, (u2 + v2) / (18 * cell2));
    return support * t * t * (3 - 2 * t) * (1 - Math.exp(-0.5 * variance));
}

// Reuse the layout as lights move, but not across changes to static occlusion.
const supportByTopology = new WeakMap<LightProbesData['tetrahedrons'], { revision: number; radii: Float64Array }>();

function probeSupportSquared (data: LightProbesData, index: number, support: Float64Array): number {
    if (support[index] > 0) return support[index];
    const probes = data.probes;
    const p = probes[index].position;
    let nearest = Infinity;
    let second = Infinity;
    let firstIndex = -1;
    let secondIndex = -1;
    for (let i = 0; i < probes.length; ++i) {
        const q = probes[i].position;
        const d2 = (p.x - q.x) ** 2 + (p.y - q.y) ** 2 + (p.z - q.z) ** 2;
        if (d2 <= 0) continue;
        if (d2 < nearest) {
            second = nearest;
            secondIndex = firstIndex;
            nearest = d2;
            firstIndex = i;
        } else if (d2 < second) {
            second = d2;
            secondIndex = i;
        }
    }
    // Two nearby probes across solid walls cannot justify extending a lone
    // donor over an entire room just because the receiver can see it through a door.
    const isolated = secondIndex >= 0 && !data.isRuntimeProbeConnected(index, firstIndex)
        && !data.isRuntimeProbeConnected(index, secondIndex);
    let radiusSquared = !isolated && Number.isFinite(second) ? nearest * Math.max(1, 4 * nearest / second) : nearest;
    if (Number.isFinite(nearest)) {
        // A probe pressed against a concave edge can see a bright patch over most
        // of its hemisphere. Its closest neighbour may still be a room away.
        // Bound extrapolation by a harmonic mean of short and open path lengths.
        // Purely one-sided contacts (e.g. the floor alone) do not change support.
        const spacing = Math.sqrt(nearest);
        const near = spacing / 16;
        const fraction = data.getRuntimeProbeEnclosure(index, near);
        if (fraction > 0) {
            const radius = 1 / (fraction / near + (1 - fraction) / Math.sqrt(radiusSquared));
            radiusSquared = Math.max(nearest / 16, radius * radius);
        }
    }
    support[index] = radiusSquared;
    return radiusSquared;
}

/**
 * After occlusion, the barycentric weights can reconstruct a position several
 * cells away. Bound that extrapolation without touching a supported sample.
 * Apply once, after either cache lookup or live queries, never to the SH itself.
 */
export function limitProbeExtrapolation (
    data: LightProbesData,
    point: Readonly<Vec3>,
    sample: RuntimeProbeWeights | null,
    normal?: Readonly<Vec3>,
): RuntimeProbeWeights | null {
    if (!sample || data.probes.length < 2) return sample;
    const { indices, weights } = sample;
    let dx = 0;
    let dy = 0;
    let dz = 0;
    for (let i = 0; i < indices.length; ++i) {
        const p = data.probes[indices[i]].position;
        dx += weights[i] * (p.x - point.x);
        dy += weights[i] * (p.y - point.y);
        dz += weights[i] * (p.z - point.z);
    }
    const errorSquared = dx * dx + dy * dy + dz * dz;
    if (errorSquared <= 1e-12) return sample;

    let support = supportByTopology.get(data.tetrahedrons);
    if (!support || support.revision !== data.runtimeVisibilityRevision) {
        support = { revision: data.runtimeVisibilityRevision, radii: new Float64Array(data.probes.length) };
        supportByTopology.set(data.tetrahedrons, support);
    }
    let limited: number[] | undefined;
    for (let i = 0; i < indices.length; ++i) {
        const index = indices[i];
        const p = data.probes[index].position;
        const x = p.x - point.x;
        const y = p.y - point.y;
        const z = p.z - point.z;
        const height = normal ? x * normal.x + y * normal.y + z * normal.z : 0;
        const scale = probeSupportSquared(data, index, support.radii);
        // Ellipsoidal support. Normal displacement is less reliable than
        // tangential displacement (e.g. a floor probe lighting a distant wall).
        const distanceSquared = x * x + y * y + z * z;
        const excess = (distanceSquared + 7 * height * height) / scale - 1;
        if (excess <= 0) continue;
        // Fade into the distance bound over half a radius of reconstruction error.
        // Never normalize again: a lone surviving donor would return to 100%.
        const confidence = 1 / (1 + (3 / 16) * excess * excess);
        const blend = Math.min(1, 4 * errorSquared / scale);
        (limited ??= weights.slice())[i] *= 1 - blend * (1 - confidence);
    }
    return limited ? { indices, weights: limited } : sample;
}

export interface ProbeDepthVisibilityData {
    readonly resolution: number;
    readonly maxDistance: number;
    /** One row-major, octahedral depth tile per probe; distances are normalized to 16 bits. */
    readonly depths: Uint16Array;
}

const maximumDepth = 0xffff;

/** Builds an approximate CPU query from depths baked at the centers of octahedral texels. */
export function createProbeDepthVisibility (
    positions: readonly Readonly<Vec3>[],
    data: ProbeDepthVisibilityData,
    bias = 0.02,
): RuntimeProbeVisibility {
    const { resolution, maxDistance, depths } = data;
    const stride = resolution * resolution;
    if (!Number.isSafeInteger(resolution) || resolution < 1 || !Number.isSafeInteger(stride)
        || !Number.isFinite(maxDistance) || maxDistance <= 0 || !Number.isFinite(bias) || bias < 0
        || !(depths instanceof Uint16Array) || !positions.length || depths.length !== positions.length * stride
        || positions.some(({ x, y, z }) => !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z))) {
        throw new RangeError('Neural probe visibility must match the probe layout and have finite depth bounds.');
    }

    const depthScale = maxDistance / maximumDepth;
    const tolerance = bias + depthScale;
    const toTexel = (value: number): number => Math.min(resolution - 1, Math.max(0, Math.floor((value * 0.5 + 0.5) * resolution)));

    return (probeIndex, receiver): boolean => {
        const probe = positions[probeIndex];
        if (!probe) return false;
        const dx = receiver.x - probe.x;
        const dy = receiver.y - probe.y;
        const dz = receiver.z - probe.z;
        const octahedralLength = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
        if (octahedralLength === 0) return true;
        if (!Number.isFinite(octahedralLength)) return false;
        let u = dx / octahedralLength;
        let v = dy / octahedralLength;
        if (dz < 0) {
            const foldedU = (1 - Math.abs(v)) * (u < 0 ? -1 : 1);
            v = (1 - Math.abs(u)) * (v < 0 ? -1 : 1);
            u = foldedU;
        }

        const closestDepth = depths[probeIndex * stride + toTexel(v) * resolution + toTexel(u)] * depthScale;
        const visibleDistance = closestDepth + tolerance;
        return dx * dx + dy * dy + dz * dz <= visibleDistance * visibleDistance;
    };
}
