import { Vec3 } from '../../cocos/core';
import { createExactProbeVisibility } from '../../cocos/gi/light-probe/neural/exact-probe-visibility';
import * as maskModule from '../../cocos/gi/light-probe/neural/probe-surface-mask';

const size = 32;

function makeQuery (probe: Vec3, triangles: readonly number[]) {
    return createExactProbeVisibility([probe], {
        bounds: new Float32Array([-20, -20, -20, 20, 20, 20]),
        links: new Int32Array([0, triangles.length / 9, -1, -1]),
        triangles: new Float32Array(triangles),
        surfaceBias: 0.001,
    });
}

test('only opposing short occluders restrict support, including near a floor-wall junction', () => {
    const floor = [-5, 0, -5, 0, 0, 10, 10, 0, 0, 5, 0, 5, 0, 0, -10, -10, 0, 0];
    const wall = [0, -5, -5, 0, 10, 0, 0, 0, 10, 0, 5, 5, 0, -10, 0, 0, 0, -10];
    const p = new Vec3(0.04, 0.04, 0);
    expect(makeQuery(p, floor).enclosedFraction!(0, 0.4)).toBe(0);
    expect(makeQuery(p, wall).enclosedFraction!(0, 0.4)).toBe(0);
    const query = makeQuery(p, [...floor, ...wall]);
    expect(query.enclosedFraction!(0, 0.01)).toBe(0);
    expect(query.enclosedFraction!(0, 0.4)).toBeCloseTo(3 / 13);
    expect(p).toEqual(new Vec3(0.04, 0.04, 0));
});

function compareMaskAgainstRays (
    probe: Vec3,
    origin: Vec3,
    edgeU: Vec3,
    edgeV: Vec3,
    triangles: readonly number[],
    resolution?: 32 | 64,
): Uint32Array {
    const query = makeQuery(probe, triangles);
    const mask = query.getSurfaceProbeMask!(origin, edgeU, edgeV, 0, resolution)!;
    const n = resolution ?? size;
    const wordsPerRow = n / 32;
    expect(mask).toHaveLength(n * wordsPerRow);
    const actual = new Uint32Array(mask.length);
    for (let row = 0; row < n; ++row) {
        for (let column = 0; column < n; ++column) {
            const receiver = Vec3.scaleAndAdd(new Vec3(), origin, edgeU, (column + 0.5) / n);
            Vec3.scaleAndAdd(receiver, receiver, edgeV, (row + 0.5) / n);
            if (!query(0, receiver)) actual[row * wordsPerRow + Math.floor(column / 32)] |= 1 << (column % 32);
        }
    }
    expect(mask).toEqual(actual);
    return mask;
}

test('marks the receiving wall shadow and preserves the doorway for a grazing floor probe', () => {
    const wall = (x0: number, x1: number): number[] => {
        const width = x1 - x0;
        return [x0, 0, 2, width, 0, 0, width, 3, 0, x0, 0, 2, width, 3, 0, 0, 3, 0];
    };
    const triangles = [...wall(-10, -0.5), ...wall(0.5, 10), -5, 0.035, -5, 10, 0, 0, 0, 0, 10];
    const origin = new Vec3(-4, 0.035, 2.5);
    const edgeU = new Vec3(8, 0, 0);
    const edgeV = new Vec3(0, 0, 2);
    const mask = compareMaskAgainstRays(new Vec3(0, 0.03643, 0), origin, edgeU, edgeV, triangles);
    expect(mask[0] >>> 31).toBe(1);
    expect(mask[0] & (1 << 16)).toBe(0);
    expect(mask[size - 1] & 1).toBe(1);
    const coplanar = compareMaskAgainstRays(new Vec3(0, 0.035, 0), origin, edgeU, edgeV, triangles);
    expect(coplanar).toEqual(mask);

    const detailed = compareMaskAgainstRays(new Vec3(0, 0.03643, 0), origin, edgeU, edgeV, triangles, 64);
    expect(detailed[1] >>> 31).toBe(1);
    expect(detailed[1] & 1).toBe(0);
    expect(detailed[2 * 63] & 1).toBe(1);
    expect(compareMaskAgainstRays(new Vec3(0, 0.035, 0), origin, edgeU, edgeV, triangles, 64)).toEqual(detailed);
});

test('clips geometry at both endpoints for a nonorthogonal receiver', () => {
    const triangles = [
        -1, 0.7, -1, 2, 0, 0, 1, 0, 2,
        -2, 2.5, -2, 4, 0, 0, 0, 0, 4, // Entirely behind the probe.
        -2, -1, -2, 4, 0, 0, 0, 0, 4, // Entirely behind the receiver.
        0, -0.1, -0.4, 0.05, 2.5, 0.7, 0.25, 1.4, -0.1,
    ];
    const mask = compareMaskAgainstRays(new Vec3(0.25, 2, 0.2), new Vec3(-2, 0, -2), new Vec3(4, 0, 0), new Vec3(1, 0, 4), triangles);
    expect(mask.some((row) => row !== 0)).toBe(true);
    expect(mask.some((row) => row !== 0xffffffff)).toBe(true);
});

test('shares only the mask for the same capture, receiver, probe and resolution', () => {
    const probe = new Vec3(0, 2, 0);
    const origin = new Vec3(-2, 0, -2);
    const edgeU = new Vec3(4, 0, 0);
    const edgeV = new Vec3(0, 0, 4);
    const blocker = [-4, 1, -4, 8, 0, 0, 4, 0, 8];
    const raster = jest.spyOn(maskModule, 'findSurfaceProbeMask');
    try {
        const query = makeQuery(probe, blocker).getSurfaceProbeMask!;
        const mask = query(origin, edgeU, edgeV, 0)!;
        expect(mask.some((word) => word !== 0)).toBe(true);
        const saved = mask.slice();
        mask.fill(0);
        expect(query(origin, edgeU, edgeV, 0)).toEqual(saved);
        expect(raster).toHaveBeenCalledTimes(1);
        expect(query(origin, edgeU, edgeV, 0, 64)).toHaveLength(128);
        const moved = new Vec3(8, 0, 8);
        expect(query(moved, edgeU, edgeV, 0)).not.toEqual(saved);
        const changed = makeQuery(probe, [8, 1, 8, 4, 0, 0, 4, 0, 4]).getSurfaceProbeMask!;
        expect(changed(origin, edgeU, edgeV, 0)).not.toEqual(saved);
        probe.set(12, 2, 12);
        expect(query(origin, edgeU, edgeV, 0)).not.toEqual(saved);
        expect(raster).toHaveBeenCalledTimes(5);
    } finally {
        raster.mockRestore();
    }
});

test('allows an explicit 32 fallback when 64 coplanar rays exceed the work budget', () => {
    const triangle = [-1, 3, -1, 2, 0, 0, 1, 0, 2];
    const positions: number[] = [];
    for (let i = 0; i < 1025; ++i) positions.push(...triangle);
    const query = makeQuery(new Vec3(0, 0, 0), positions);
    const origin = new Vec3(-2, 0, -2);
    const edgeU = new Vec3(4, 0, 0);
    const edgeV = new Vec3(0, 0, 4);
    expect(query.getSurfaceProbeMask!(origin, edgeU, edgeV, 0, 64)).toBeNull();
    expect(Array.from(query.getSurfaceProbeMask!(origin, edgeU, edgeV, 0, 32)!)).toEqual(new Array<number>(32).fill(0));
});

test('cooperative exact masks yield inside raster and coplanar rays without changing the result', () => {
    const origin = new Vec3(-2, 0, -2);
    const edgeU = new Vec3(4, 0, 0);
    const edgeV = new Vec3(0, 0, 4);
    for (const [probe, blockers] of [
        [new Vec3(0, 2, 0), [-4, 1, -4, 8, 0, 0, 4, 0, 8]],
        [new Vec3(0, 0, 0), [-2, -1, 1, 4, 0, 0, 2, 2, 0]],
    ] as const) {
        const sync = makeQuery(probe, blockers).getSurfaceProbeMask!(origin, edgeU, edgeV, 0, 64);
        const work = makeQuery(probe, blockers).getSurfaceProbeMaskSteps!(origin, edgeU, edgeV, 0, 64);
        let slices = 0;
        let step = work.next();
        while (!step.done) {
            step = work.next();
            ++slices;
        }
        expect(slices).toBeGreaterThan(30);
        expect(step.value).toEqual(sync);
    }
});
