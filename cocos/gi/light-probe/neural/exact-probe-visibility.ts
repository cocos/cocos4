import type { Vec3 } from '../../../core';
import { findSurfaceBlockers, findSurfaceBlockerSteps } from './surface-blockers';
import { findSurfaceProbeMask, findSurfaceProbeMaskSteps } from './probe-surface-mask';
import { finishProbeVisibilityWork } from './probe-visibility';
import { readReceiverVisibilityCache } from './receiver-visibility-cache';
import type { RuntimeProbeVisibility } from './probe-visibility';

const maxCachedSurfaceMasks = 4096;

export interface ProbeReceiverOccluders {
    /** Minimum and maximum coordinates for each BVH node. */
    readonly bounds: Float32Array;
    /** Leaf start/end and child indices. Leaf children are negative. */
    readonly links: Int32Array;
    /** Origin and two edge vectors for each triangle in leaf order. */
    readonly triangles: Float32Array;
    readonly surfaceBias: number;
}

/** Reuse the Worker geometry for discrete receiver samples that need exact visibility. */
export function createExactProbeVisibility (
    positions: readonly Readonly<Vec3>[],
    geometry: ProbeReceiverOccluders,
    receiverCache?: ArrayBuffer,
): RuntimeProbeVisibility {
    const { bounds, links, triangles, surfaceBias } = geometry;
    if (!(bounds instanceof Float32Array) || !(links instanceof Int32Array) || !(triangles instanceof Float32Array)
        || !bounds.length || bounds.length % 6 || links.length !== bounds.length / 6 * 4
        || !triangles.length || triangles.length % 9 || !Number.isFinite(surfaceBias) || surfaceBias <= 0) {
        throw new RangeError('Invalid neural probe receiver geometry.');
    }

    const stack: number[] = [];
    const surfaceMasks = new Map<string, Uint32Array | null>();
    const query: RuntimeProbeVisibility = (probeIndex, receiver): boolean => {
        const probe = positions[probeIndex];
        if (!probe) return false;
        const origin = [probe.x, probe.y, probe.z];
        const direction = [receiver.x - probe.x, receiver.y - probe.y, receiver.z - probe.z];
        const distance = Math.hypot(direction[0], direction[1], direction[2]);
        if (!Number.isFinite(distance)) return false;
        if (distance <= surfaceBias) return true;
        const inverse = direction.map((axis) => (axis ? 1 / axis : 0));
        const epsilon = 0.5 * surfaceBias / distance;
        let queued = 1;
        stack[0] = 0;
        while (queued) {
            const node = stack[--queued];
            if (!crossesBox(bounds, node * 6, origin, inverse, epsilon)) continue;
            const link = node * 4;
            if (links[link + 2] >= 0) {
                stack[queued++] = links[link + 3];
                stack[queued++] = links[link + 2];
                continue;
            }
            for (let triangle = links[link]; triangle < links[link + 1]; ++triangle) {
                if (crossesTriangle(triangles, triangle * 9, origin, direction, epsilon)) return false;
            }
        }
        return true;
    };
    query.enclosedFraction = (index, radius): number => {
        const p = positions[index];
        if (!p || radius <= surfaceBias) return 0;
        // 13 antipodal pairs (cube faces, edges and corners). A single plane
        // cannot block both ends, regardless of its orientation. The result is
        // cached per probe, independent of the light, material and receiver.
        const end = p.clone();
        let enclosed = 0;
        for (let x = 0; x <= 1; ++x) {
            for (let y = -1; y <= 1; ++y) {
                for (let z = -1; z <= 1; ++z) {
                    if (x === 0 && (y < 0 || (y === 0 && z <= 0))) continue;
                    const step = radius / Math.sqrt(x * x + y * y + z * z);
                    end.set(p.x + step * x, p.y + step * y, p.z + step * z);
                    if (query(index, end)) continue;
                    end.set(p.x - step * x, p.y - step * y, p.z - step * z);
                    if (!query(index, end)) ++enclosed;
                }
            }
        }
        return enclosed / 13;
    };
    query.getSurfaceBlockers = (origin, edgeU, edgeV, maxSegments): readonly number[] | null => (
        findSurfaceBlockers(bounds, links, triangles, origin, edgeU, edgeV, maxSegments)
    );
    query.getSurfaceBlockerSteps = (origin, edgeU, edgeV, maxSegments): ReturnType<typeof findSurfaceBlockerSteps> => (
        findSurfaceBlockerSteps(bounds, links, triangles, origin, edgeU, edgeV, maxSegments)
    );
    function* prepareMask (
        origin: Readonly<Vec3>,
        edgeU: Readonly<Vec3>,
        edgeV: Readonly<Vec3>,
        probeIndex: number,
        resolution: 32 | 64,
        cooperative: boolean,
    ): Generator<void, Uint32Array | null, undefined> {
        const probe = positions[probeIndex];
        if (!probe) return null;
        // A visibility query belongs to one immutable capture and probe layout. Keep the exact masks
        // when a receiver is recreated, including when a volume temporarily disables occlusion.
        const key = [probeIndex, resolution, probe.x, probe.y, probe.z,
            origin.x, origin.y, origin.z, edgeU.x, edgeU.y, edgeU.z, edgeV.x, edgeV.y, edgeV.z].join(',');
        const cached = surfaceMasks.get(key);
        if (cached !== undefined) return cached?.slice() ?? null;
        const from = [probe.x, probe.y, probe.z];
        const direction = [0, 0, 0];
        const triangleOccludes = (triangle: number, point: Readonly<Vec3>): boolean => {
            direction[0] = point.x - probe.x;
            direction[1] = point.y - probe.y;
            direction[2] = point.z - probe.z;
            const distance = Math.hypot(direction[0], direction[1], direction[2]);
            return distance > surfaceBias && crossesTriangle(triangles, triangle * 9, from, direction, 0.5 * surfaceBias / distance);
        };
        const visible = (point: Readonly<Vec3>): boolean => query(probeIndex, point);
        const args = [geometry, origin, edgeU, edgeV, probe, triangleOccludes, visible, resolution] as const;
        const mask = cooperative ? yield* findSurfaceProbeMaskSteps(...args) : findSurfaceProbeMask(...args);
        if (surfaceMasks.size >= maxCachedSurfaceMasks) {
            const oldest = surfaceMasks.keys().next();
            if (!oldest.done) surfaceMasks.delete(oldest.value);
        }
        surfaceMasks.set(key, mask?.slice() ?? null);
        return mask;
    }
    query.getSurfaceProbeMask = (origin, edgeU, edgeV, probeIndex, resolution = 32): Uint32Array | null => (
        finishProbeVisibilityWork(prepareMask(origin, edgeU, edgeV, probeIndex, resolution, false))
    );
    query.getSurfaceProbeMaskSteps = (origin, edgeU, edgeV, probeIndex, resolution = 32): ReturnType<typeof prepareMask> => (
        prepareMask(origin, edgeU, edgeV, probeIndex, resolution, true)
    );
    query.readBakedReceiver = readReceiverVisibilityCache(receiverCache, positions, geometry);
    return query;
}

function crossesBox (bounds: Float32Array, offset: number, origin: number[], inverse: number[], epsilon: number): boolean {
    let entry = epsilon;
    let exit = 1 - epsilon;
    for (let axis = 0; axis < 3; ++axis) {
        const min = bounds[offset + axis];
        const max = bounds[offset + axis + 3];
        const coordinate = origin[axis];
        const scale = inverse[axis];
        if (!scale) {
            if (coordinate < min || coordinate > max) return false;
            continue;
        }
        const a = (min - coordinate) * scale;
        const b = (max - coordinate) * scale;
        entry = Math.max(entry, Math.min(a, b));
        exit = Math.min(exit, Math.max(a, b));
        if (entry > exit) return false;
    }
    return true;
}

function crossesTriangle (
    triangles: Float32Array,
    offset: number,
    origin: number[],
    direction: number[],
    epsilon: number,
): boolean {
    const ux = triangles[offset + 3];
    const uy = triangles[offset + 4];
    const uz = triangles[offset + 5];
    const vx = triangles[offset + 6];
    const vy = triangles[offset + 7];
    const vz = triangles[offset + 8];
    const [dx, dy, dz] = direction;
    const hx = dy * vz - dz * vy;
    const hy = dz * vx - dx * vz;
    const hz = dx * vy - dy * vx;
    const determinant = ux * hx + uy * hy + uz * hz;
    if (determinant === 0) return false;
    const rx = origin[0] - triangles[offset];
    const ry = origin[1] - triangles[offset + 1];
    const rz = origin[2] - triangles[offset + 2];
    const inverse = 1 / determinant;
    const u = (rx * hx + ry * hy + rz * hz) * inverse;
    if (u < -1e-7 || u > 1 + 1e-7) return false;
    const qx = ry * uz - rz * uy;
    const qy = rz * ux - rx * uz;
    const qz = rx * uy - ry * ux;
    const v = (dx * qx + dy * qy + dz * qz) * inverse;
    if (v < -1e-7 || u + v > 1 + 1e-7) return false;
    const t = (vx * qx + vy * qy + vz * qz) * inverse;
    return t > epsilon && t < 1 - epsilon;
}
