import type { Vec3 } from '../../../core';
import { findSurfaceBlockers } from './surface-blockers';
import { findSurfaceProbeMask } from './probe-surface-mask';
import type { RuntimeProbeVisibility } from './probe-visibility';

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
): RuntimeProbeVisibility {
    const { bounds, links, triangles, surfaceBias } = geometry;
    if (!(bounds instanceof Float32Array) || !(links instanceof Int32Array) || !(triangles instanceof Float32Array)
        || !bounds.length || bounds.length % 6 || links.length !== bounds.length / 6 * 4
        || !triangles.length || triangles.length % 9 || !Number.isFinite(surfaceBias) || surfaceBias <= 0) {
        throw new RangeError('Invalid neural probe receiver geometry.');
    }

    const stack: number[] = [];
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
    query.getSurfaceBlockers = (origin, edgeU, edgeV, maxSegments): readonly number[] | null => (
        findSurfaceBlockers(bounds, links, triangles, origin, edgeU, edgeV, maxSegments)
    );
    query.getSurfaceProbeMask = (origin, edgeU, edgeV, probeIndex, resolution: 32 | 64 = 32): Uint32Array | null => {
        const probe = positions[probeIndex];
        if (!probe) return null;
        const from = [probe.x, probe.y, probe.z];
        const direction = [0, 0, 0];
        return findSurfaceProbeMask(geometry, origin, edgeU, edgeV, probe, (triangle, point) => {
            direction[0] = point.x - probe.x;
            direction[1] = point.y - probe.y;
            direction[2] = point.z - probe.z;
            const distance = Math.hypot(direction[0], direction[1], direction[2]);
            return distance > surfaceBias && crossesTriangle(triangles, triangle * 9, from, direction, 0.5 * surfaceBias / distance);
        }, (point) => query(probeIndex, point), resolution);
    };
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
