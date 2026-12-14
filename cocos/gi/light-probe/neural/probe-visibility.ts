import type { Vec3 } from '../../../core';
import type { BakedReceiverLookup } from './receiver-visibility-cache';

/**
 * Receiver-to-probe visibility for one fixed probe layout and one static scene.
 * The callback must remain stable until a new visibility query is installed.
 */
export interface RuntimeProbeVisibility {
    (probeIndex: number, receiver: Readonly<Vec3>): boolean;
    readBakedReceiver?: BakedReceiverLookup;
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
