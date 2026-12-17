import { Vec3 } from '../../cocos/core';
import { createExactProbeVisibility } from '../../cocos/gi/light-probe/neural/exact-probe-visibility';

const origin = new Vec3(0, 0.035, 0);
const right = new Vec3(4, 0, 0);
const forward = new Vec3(0, 0, 4);

function wall (start: number, end: number, z: number): number[] {
    const width = end - start;
    return [start, 0, z, width, 0, 0, width, 2, 0, start, 0, z, width, 2, 0, 0, 2, 0];
}

function query (triangles: number[]): NonNullable<ReturnType<typeof createExactProbeVisibility>['getSurfaceBlockers']> {
    return createExactProbeVisibility([], {
        bounds: new Float32Array([-20, -20, -20, 20, 20, 20]),
        links: new Int32Array([0, triangles.length / 9, -1, -1]),
        triangles: new Float32Array(triangles),
        surfaceBias: 0.035,
    }).getSurfaceBlockers!;
}

function canonical (segments: readonly number[] | null): number[][] {
    const lines: number[][] = [];
    for (let i = 0; i < segments!.length; i += 4) {
        const [u0, v0, u1, v1] = segments!.slice(i, i + 4).map((value) => Math.round(value * 1e5) / 1e5);
        lines.push(u0 < u1 || (u0 === u1 && v0 < v1) ? [u0, v0, u1, v1] : [u1, v1, u0, v0]);
    }
    return lines.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

test('clips and merges triangles crossing a receiver while ignoring the coplanar floor', () => {
    const intersect = query([...wall(-1, 5, 2), 0, 0.035, 0, 4, 0, 0, 0, 0, 4]);
    expect(canonical(intersect(origin, right, forward, 32))).toEqual([[0, 0.5, 1, 0.5]]);
});

test('does not close a doorway or collapse parallel slab faces', () => {
    const intersect = query([...wall(-1, 1, 2), ...wall(3, 5, 2), ...wall(-1, 5, 2.5)]);
    expect(canonical(intersect(origin, right, forward, 32))).toEqual([[0, 0.5, 0.25, 0.5], [0, 0.625, 1, 0.625], [0.75, 0.5, 1, 0.5]]);
    expect(intersect(origin, right, forward, 2)).toBeNull();
});

test('projects to the local UV basis of a nonorthogonal receiver', () => {
    const intersect = query(wall(-1, 10, 2));
    expect(canonical(intersect(origin, right, new Vec3(2, 0, 4), 32))).toEqual([[0, 0.5, 1, 0.5]]);
});
