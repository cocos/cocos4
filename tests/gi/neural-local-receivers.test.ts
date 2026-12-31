import { Vec3 } from '../../cocos/core';
import { ProbePoseTimeout } from '../../cocos/gi/light-probe/solvers/geometry-worker-client';
import { NeuralProbeSurfaceQuality, nominalProbeSpacing, ProbeLocalReceivers } from '../../cocos/gi/light-probe/receivers/local-receivers';
import type { LocalReceiverLight, LocalReceiverLighting } from '../../cocos/gi/light-probe/receivers/local-receivers';
import type { ProbePlanarRayCount, ProbePlanarSite } from '../../cocos/gi/light-probe/solvers/geometry-guide-client';
import type { ProbePoint } from '../../cocos/gi/light-probe/runtime/types';

function lightAt (x: number, id = 'lamp'): LocalReceiverLight {
    return { id, kind: 'omni', input: [x, 1, 0], range: 8, tint: [2, 1, 0.5] };
}

function boxAt (x: number): Vec3[] {
    return [
        new Vec3(x - 1, 0, 0), new Vec3(x + 1, 0, 0), new Vec3(x, -1, 0),
        new Vec3(x, 1, 0), new Vec3(x, 0, -1), new Vec3(x, 0, 1),
    ];
}

function deferredResult (): { promise: Promise<Float32Array[]>; resolve: (value: Float32Array[]) => void } {
    let resolve!: (value: Float32Array[]) => void;
    const promise = new Promise<Float32Array[]>((settle) => { resolve = settle; });
    return { promise, resolve };
}

async function advance (milliseconds: number): Promise<void> {
    jest.advanceTimersByTime(milliseconds);
    await Promise.resolve();
    await Promise.resolve();
}

test('packs independent box SH, bounds the solve, and reuses paths when the light moves within its selection', async () => {
    jest.useFakeTimers();
    const setup = jest.fn(async (_points: readonly ProbePoint[]) => {});
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]);
    const changed = jest.fn();
    const receivers = new ProbeLocalReceivers({ prepareReceivers: setup, evaluateReceivers: evaluate }, new Vec3(), changed);
    try {
        const near = receivers.register(boxAt(0))!;
        for (let i = 1; i < 21; ++i) receivers.register(boxAt(i * 3));
        const far = receivers.register(boxAt(66))!;

        receivers.setLights([lightAt(0)]);
        await advance(1);
        expect(setup).toHaveBeenCalledTimes(1);
        expect(setup.mock.calls[0][0]).toHaveLength(120);
        expect(near.result).toBeNull();
        await advance(90);
        expect(near.result?.weight).toBeGreaterThan(0);
        expect(near.result?.weight).toBeLessThan(1);
        await advance(160);
        expect(near.result?.coefficients[0]).toBeCloseTo(2 * Math.PI);
        expect(near.result?.coefficients[1]).toBeCloseTo(Math.PI);
        expect(near.result?.weight).toBe(1);
        expect(far.result).toBeNull();

        const revision = near.revision;
        receivers.setLights([lightAt(0.5)]);
        await advance(101);
        await advance(250);
        expect(setup).toHaveBeenCalledTimes(1);
        expect(evaluate).toHaveBeenCalledTimes(2);
        expect(near.revision).toBeGreaterThan(revision);
        expect(changed).toHaveBeenLastCalledWith(20, expect.any(Number));
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('box falloff and selection do not depend on which lamp first prepared the paths', async () => {
    jest.useFakeTimers();
    const setup = jest.fn(async () => {});
    const evaluate = jest.fn(async (lights: LocalReceiverLight[], count: number) => lights.map(() => new Float32Array(count).fill(1)));
    const receivers = new ProbeLocalReceivers({ prepareReceivers: setup, evaluateReceivers: evaluate }, new Vec3(), jest.fn());
    try {
        const boxes = Array.from({ length: 21 }, (_, i) => receivers.register(boxAt(i * 3))!);
        const weights = (): number[] => boxes.map((box) => box.result?.weight ?? 0);
        const solve = async (lights: LocalReceiverLight[]): Promise<void> => {
            receivers.setLights(lights);
            await advance(120);
            await advance(250);
        };
        const a = lightAt(0, 'a');
        const b = lightAt(0, 'b');
        await solve([a, b]);
        const expected = weights();
        expect(expected[19]).toBeGreaterThan(0);
        expect(expected[19]).toBeLessThan(1);
        await solve([a]);
        await solve([a, b]);
        expect(weights()).toEqual(expected);
        expect(setup).toHaveBeenCalledTimes(1);
        await solve([a, { ...b, tint: [1, 1, 1] }]);
        expect(weights()).toEqual(expected);
        // A previous solve at the opposite end favored box 20 over box 19.
        await solve([lightAt(60, 'b')]);
        await solve([b, a]);
        expect(weights()).toEqual(expected);
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('only one solve is in flight and turning the light off invalidates its late result', async () => {
    jest.useFakeTimers();
    const first = deferredResult();
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)])
        .mockImplementationOnce(() => first.promise);
    const receivers = new ProbeLocalReceivers({ prepareReceivers: async () => {}, evaluateReceivers: evaluate }, new Vec3(), () => {});
    try {
        const box = receivers.register(boxAt(0))!;
        receivers.setLights([lightAt(0), lightAt(1, 'other')]);
        await advance(1);
        receivers.setLights([lightAt(1), lightAt(1, 'other')]);
        receivers.setLights([lightAt(2), lightAt(1, 'other')]);
        await advance(150);
        expect(evaluate).toHaveBeenCalledTimes(1);

        receivers.setLights([lightAt(1, 'other')]);
        first.resolve([new Float32Array(162).fill(9), new Float32Array(162).fill(1)]);
        await advance(1);
        expect(box.result).toBeNull();

        await advance(101);
        expect(evaluate).toHaveBeenCalledTimes(2);
        await advance(250);
        expect(box.result?.coefficients[0]).toBeCloseTo(2 * Math.PI);
        receivers.setLights([]);
        expect(box.result).toBeNull();
        box.release();
        expect(box.result).toBeNull();
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('mobile receivers retire stale local light and solve the final pose after movement pauses', async () => {
    jest.useFakeTimers();
    const prepare = jest.fn(async () => {});
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]);
    const receivers = new ProbeLocalReceivers(
        { prepareReceivers: prepare, evaluateReceivers: evaluate }, new Vec3(), () => {}, undefined, false, 0, true,
    );
    try {
        const box = receivers.register(boxAt(0))!;
        receivers.setLights([lightAt(0)]);
        await advance(1);
        await advance(250);
        expect(box.result?.weight).toBe(1);
        const visits = jest.spyOn(receivers['receivers'], Symbol.iterator);
        for (let x = 1; x <= 6; ++x) {
            visits.mockClear();
            receivers.setLights([lightAt(x)]);
            if (x > 1) expect(visits).not.toHaveBeenCalled();
            await advance(50);
        }
        visits.mockRestore();
        expect(box.result).toBeNull();
        expect(evaluate).toHaveBeenCalledTimes(1);
        await advance(140);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(evaluate).toHaveBeenCalledTimes(2);
        expect(evaluate.mock.calls[1][0]).toEqual([lightAt(6)]);
        await advance(250);
        expect(box.result?.weight).toBe(1);
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('switches the local solver without clearing its current lighting or accepting obsolete replies', async () => {
    jest.useFakeTimers();
    const obsolete = deferredResult();
    const oldGuide = {
        prepareReceivers: jest.fn(async () => {}),
        evaluateReceivers: jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]),
    };
    const closeOldGuide = jest.fn(() => obsolete.resolve([new Float32Array(162).fill(9)]));
    const newGuide = {
        prepareReceivers: jest.fn(async () => {}),
        evaluateReceivers: jest.fn(async (_, count: number) => [new Float32Array(count).fill(2)]),
    };
    const receivers = new ProbeLocalReceivers(oldGuide, new Vec3(), () => {}, closeOldGuide);
    try {
        const box = receivers.register(boxAt(0))!;
        receivers.setLights([lightAt(0)]);
        await advance(1);
        await advance(250);
        const previous = box.result;
        expect(previous?.coefficients[0]).toBeCloseTo(2 * Math.PI);

        oldGuide.evaluateReceivers.mockImplementationOnce(() => obsolete.promise);
        receivers.setLights([lightAt(1)]);
        await advance(1);
        expect(oldGuide.evaluateReceivers).toHaveBeenCalledTimes(2);
        receivers.replaceGuide(newGuide, () => {});
        expect(closeOldGuide).toHaveBeenCalledTimes(1);
        expect(box.result).toBe(previous);
        await advance(1);
        expect(box.result).toBe(previous);
        await advance(101);
        expect(newGuide.prepareReceivers).toHaveBeenCalledTimes(1);
        expect(newGuide.evaluateReceivers).toHaveBeenCalledTimes(1);
        await advance(250);
        expect(box.result?.coefficients[0]).toBeCloseTo(4 * Math.PI);
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('geometry fallback only samples planes where a single donor dominates the interior', async () => {
    jest.useFakeTimers();
    const prepare = jest.fn(async (_points: readonly ProbePoint[], _sites: readonly ProbePlanarSite[], _raysPerSite: ProbePlanarRayCount) => {});
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]);
    const receivers = new ProbeLocalReceivers({ prepareReceivers: prepare, evaluateReceivers: evaluate },
        new Vec3(), jest.fn(), undefined, 'fallback');
    try {
        const points = Array.from({ length: 16 }, (_, i) => new Vec3(i % 4, Math.floor(i / 4), 0));
        const normal = new Vec3(0, 0, 1);
        const multi = { indices: [1, 2], weights: [0.6, 0.4] };
        const lone = { indices: [1], weights: [1] };
        const weights = points.map(() => lone);
        weights[5] = multi;
        weights[6] = { indices: [2], weights: [1] };
        expect(receivers.register(points, normal, weights)).toBeNull();
        weights[6] = lone;
        const receiver = receivers.register(points, normal, weights)!;
        expect(receiver).not.toBeNull();
        receivers.setLights([lightAt(0)]);
        await advance(1);
        expect(prepare.mock.calls[0][1]).toHaveLength(5);
        expect(prepare.mock.calls[0][2]).toBe(32);
        await advance(100);
        expect(receiver.result?.coefficients).toHaveLength(15);
        receivers.setLights([lightAt(1)]);
        await advance(1);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(evaluate).toHaveBeenCalledTimes(2);
        receivers.setLights([]);
        expect(receiver.result).toBeNull();
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('a shared planar queue timeout preserves previous lighting and retries the newest selection', async () => {
    jest.useFakeTimers();
    const prepare = jest.fn(async () => {});
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]);
    const receivers = new ProbeLocalReceivers({ prepareReceivers: prepare, evaluateReceivers: evaluate },
        new Vec3(), jest.fn(), undefined, 'fallback');
    try {
        const points = Array.from({ length: 16 }, (_, i) => new Vec3(i % 4, Math.floor(i / 4), 0));
        const weights = points.map(() => ({ indices: [1], weights: [1] }));
        const receiver = receivers.register(points, new Vec3(0, 0, 1), weights)!;
        receivers.setLights([lightAt(0)]);
        await advance(1);
        await advance(250);
        expect(receiver.result?.coefficients[0]).toBe(2);

        evaluate.mockRejectedValueOnce(new ProbePoseTimeout());
        receivers.setLights([lightAt(1)]);
        await advance(1);
        expect(receiver.result?.coefficients[0]).toBe(2);
        expect(evaluate).toHaveBeenCalledTimes(2);
        evaluate.mockImplementationOnce(async (_, count) => [new Float32Array(count).fill(3)]);
        receivers.setLights([lightAt(2)]);
        await advance(100);
        await advance(250);
        expect(prepare).toHaveBeenCalledTimes(2);
        expect(evaluate.mock.calls.map(([lights]) => lights[0].input[0])).toEqual([0, 1, 2]);
        expect(receiver.result?.coefficients[0]).toBe(6);
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('one geometry batch packs five-site donor fallbacks and sparse 4x4 planes without duplicate receivers', async () => {
    jest.useFakeTimers();
    const prepare = jest.fn(async (_points: readonly ProbePoint[], _sites: readonly ProbePlanarSite[], _raysPerSite: ProbePlanarRayCount) => {});
    const evaluate = jest.fn(async (_, count: number) => [Float32Array.from({ length: count }, (__, i) => i + 1)]);
    const spacing = nominalProbeSpacing(24, 8, 24, 72);
    expect(spacing).toBeCloseTo(4);
    expect(nominalProbeSpacing(24, 0, 24, 72)).toBe(Infinity);
    const receivers = new ProbeLocalReceivers({ prepareReceivers: prepare, evaluateReceivers: evaluate },
        new Vec3(), jest.fn(), undefined, 'fallback', 0, true, spacing);
    try {
        const grid = (width: number, height: number): Vec3[] => Array.from({ length: 16 },
            (_, i) => new Vec3(i % 4 * width / 3, 0, Math.floor(i / 4) * height / 3));
        const normal = new Vec3(0, 1, 0);
        const large = grid(24, 8);
        const regular = grid(15, 8);
        const multi = large.map(() => ({ indices: [1, 2], weights: [0.6, 0.4] }));
        const lone = large.map(() => ({ indices: [1], weights: [1] }));
        expect(receivers.register(regular, normal)).toBeNull();
        expect(receivers.register(regular, normal, multi)).toBeNull();
        expect(receivers.register(grid(24, 0.5), normal)).toBeNull();
        expect(receivers.register(large, normal, lone)).toBeNull();
        const before = receivers.register(regular, normal, lone)!;
        const detail = receivers.register(large, normal)!;
        const after = receivers.register(regular, normal, lone)!;
        receivers.setLights([lightAt(0)]);
        await advance(1);
        await advance(250);
        expect(prepare.mock.calls[0][1]).toHaveLength(5 + 16 + 5);
        expect(prepare.mock.calls[0][2]).toBe(32);
        expect(before.result?.coefficients[0]).toBe(2);
        expect(detail.result?.coefficients).toHaveLength(48);
        expect(detail.result?.coefficients[0]).toBe(32);
        expect(detail.result?.weight).toBe(1);
        expect(after.result?.coefficients[0]).toBe(128);
        receivers.setLights([lightAt(1)]);
        await advance(100);
        expect(evaluate).toHaveBeenCalledTimes(1);
        await advance(100);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(evaluate).toHaveBeenCalledTimes(2);
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('geometry limits sparse grids to the four nearest eligible planes while retaining the donor fallback', async () => {
    jest.useFakeTimers();
    const prepare = jest.fn(async (_points: readonly ProbePoint[], _sites: readonly ProbePlanarSite[]) => {});
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]);
    const receivers = new ProbeLocalReceivers({ prepareReceivers: prepare, evaluateReceivers: evaluate },
        new Vec3(), jest.fn(), undefined, 'fallback', 0, false, 1);
    try {
        const grid = (x: number, pitch: number): Vec3[] => Array.from({ length: 16 },
            (_, i) => new Vec3(x, i % 4 * pitch, Math.floor(i / 4) * pitch));
        const normal = new Vec3(-1, 0, 0);
        const planes = [50, 40, 30, 20, 10, 0].map((x) => receivers.register(grid(x, 2), normal)!);
        const small = grid(0, 1);
        const fallback = receivers.register(small, normal, small.map(() => ({ indices: [2], weights: [1] })))!;
        receivers.setLights([lightAt(0)]);
        await advance(1);
        await advance(100);
        expect(prepare.mock.calls[0][1]).toHaveLength(4 * 16 + 5);
        expect(planes[0].result).toBeNull();
        // The surface cells have twice the nominal pitch on both axes.
        // Their 16 local answers must leave room for masked probe detail.
        expect(planes[5].result?.weight).toBeCloseTo(0.25);
        expect(fallback.result?.weight).toBe(1);
        receivers.setLights([lightAt(50)]);
        await advance(1);
        await advance(100);
        expect(planes[0].result?.weight).toBeCloseTo(0.25);
        expect(planes[5].result).toBeNull();
        expect(fallback.result?.weight).toBe(1);
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('local receivers prioritize a sparse wall within the detailed site budget without promoting ordinary walls', async () => {
    jest.useFakeTimers();
    const prepare = jest.fn(async (_points: readonly ProbePoint[], _sites: readonly ProbePlanarSite[]) => {});
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]);
    const receivers = new ProbeLocalReceivers({ prepareReceivers: prepare, evaluateReceivers: evaluate },
        new Vec3(), jest.fn(), undefined, true, 1, false, 1);
    try {
        receivers.setPlanarQuality(NeuralProbeSurfaceQuality.Low);
        const wall = (x: number, pitch: number): LocalReceiverLighting => receivers.register(
            Array.from({ length: 16 }, (_, i) => new Vec3(x, i % 4 * pitch, Math.floor(i / 4) * pitch)),
            new Vec3(-1, 0, 0),
        )!;
        for (let i = 0; i < 12; ++i) wall(2 + i * 0.1, 1);
        const sparse = wall(6, 2);
        const regular = wall(5, 1);
        receivers.setLights([lightAt(0)]);
        await advance(1);
        await advance(250);
        expect(prepare.mock.calls[0][1]).toHaveLength(12 * 16);
        expect(sparse.result?.weight).toBeCloseTo(0.25);
        expect(regular.result).toBeNull();
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('limits planar sites while reserving wall coverage and uses already integrated diffuse RGB', async () => {
    jest.useFakeTimers();
    const prepare = jest.fn(async (_points: readonly ProbePoint[], _sites: readonly ProbePlanarSite[], _raysPerSite: ProbePlanarRayCount) => {});
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]);
    const receivers = new ProbeLocalReceivers(
        { prepareReceivers: prepare, evaluateReceivers: evaluate }, new Vec3(), () => {}, undefined, true,
    );
    try {
        const grid = (floor: boolean, offset: number): Vec3[] => Array.from({ length: 16 }, (_, i) => (floor
            ? new Vec3(i % 4, offset, Math.floor(i / 4))
            : new Vec3(offset, i % 4, Math.floor(i / 4))));
        for (let i = 0; i < 50; ++i) receivers.register(grid(true, i * 0.1), new Vec3(0, 1, 0));
        const wall = receivers.register(grid(false, 10), new Vec3(-1, 0, 0))!;
        receivers.setLights([lightAt(0)]);
        await advance(1);
        await advance(250);

        const [points, sites, rays] = prepare.mock.calls[0];
        expect(points).toHaveLength(0);
        expect(sites).toHaveLength(480);
        expect(rays).toBe(64);
        expect(sites.slice(-1)[0].slice(3)).toEqual([-1, 0, 0]);
        expect(wall.result?.weight).toBe(1);
        expect(wall.result?.coefficients[0]).toBe(2);
        expect(wall.result?.coefficients[1]).toBe(1);

        receivers.setPlanarQuality(NeuralProbeSurfaceQuality.Low);
        await advance(1);
        await advance(250);
        expect(prepare.mock.calls[1][1]).toHaveLength(192);
        expect(prepare.mock.calls[1][2]).toBe(32);
        expect(wall.result?.weight).toBe(1);

        receivers.setPlanarQuality(NeuralProbeSurfaceQuality.High);
        await advance(1);
        await advance(250);
        expect(prepare.mock.calls[2][1]).toHaveLength(768);
        expect(prepare.mock.calls[2][2]).toBe(96);
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('gives wide ground surfaces priority over nearby small horizontal caps within the same budget', async () => {
    jest.useFakeTimers();
    const prepare = jest.fn(async (_points: readonly ProbePoint[], _sites: readonly ProbePlanarSite[]) => {});
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]);
    const receivers = new ProbeLocalReceivers(
        { prepareReceivers: prepare, evaluateReceivers: evaluate }, new Vec3(), () => {}, undefined, true, 2,
    );
    try {
        const grid = (sample: (u: number, v: number) => Vec3): Vec3[] => Array.from(
            { length: 16 },
            (_, i) => sample((i % 4) / 3, Math.floor(i / 4) / 3),
        );
        for (let i = 0; i < 12; ++i) {
            receivers.register(grid((u, v) => new Vec3(u * 1.5, 0, 2.4 + i * 0.1 + v * 1.5)), new Vec3(0, 1, 0));
        }
        for (let i = 0; i < 20; ++i) {
            receivers.register(grid((u, v) => new Vec3(i * 0.1, u * 3, v * 3)), new Vec3(-1, 0, 0));
        }
        const ground = receivers.register(grid((u, v) => new Vec3(5 + u * 8, 0, -4 + v * 8)), new Vec3(0, 1, 0));

        receivers.setLights([lightAt(0)]);
        await advance(1);
        await advance(250);

        expect(prepare.mock.calls[0][1]).toHaveLength(480);
        expect(ground?.result?.weight).toBe(1);
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test('fades detailed diffuse near the budget cutoff while keeping nearby detail', async () => {
    jest.useFakeTimers();
    const prepare = jest.fn(async (_points: readonly ProbePoint[], _sites: readonly ProbePlanarSite[]) => {});
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]);
    const receivers = new ProbeLocalReceivers(
        { prepareReceivers: prepare, evaluateReceivers: evaluate }, new Vec3(), () => {}, undefined, true,
    );
    try {
        receivers.setPlanarQuality(NeuralProbeSurfaceQuality.Low);
        const wall = (x: number): LocalReceiverLighting => receivers.register(
            Array.from({ length: 16 }, (_, i) => new Vec3(x, i % 4, Math.floor(i / 4))),
            new Vec3(-1, 0, 0),
        )!;
        const near = wall(1);
        for (let x = 2; x <= 11; ++x) wall(x);
        const edge = wall(11.8);
        const outside = wall(12);
        receivers.setLights([lightAt(0)]);
        await advance(1);
        await advance(250);

        expect(prepare.mock.calls[0][1]).toHaveLength(12 * 16);
        expect(near.result?.weight).toBe(1);
        expect(edge.result?.weight).toBeGreaterThan(0);
        expect(edge.result?.weight).toBeLessThan(0.1);
        expect(outside.result).toBeNull();

        receivers.setLights([lightAt(11.8)]);
        await advance(1);
        await advance(250);
        expect(edge.result?.weight).toBe(1);
    } finally {
        receivers.dispose();
        jest.useRealTimers();
    }
});

test.each([false, true, 'coarse'] as const)('skips ranking within the receiver budget (%s)', async (mode) => {
    jest.useFakeTimers();
    const prepare = jest.fn(async () => {});
    const evaluate = jest.fn(async (_, count: number) => [new Float32Array(count).fill(1)]);
    const receivers = new ProbeLocalReceivers(
        { prepareReceivers: prepare, evaluateReceivers: evaluate }, new Vec3(), () => {}, undefined, mode,
    );
    const distance = jest.spyOn(Vec3, 'distance');
    const hypot = jest.spyOn(Math, 'hypot');
    try {
        const boxes = [3, 0].map((x) => (mode ? receivers.register(
            Array.from({ length: 16 }, (_, i) => new Vec3(x, i % 4, Math.floor(i / 4))),
            new Vec3(-1, 0, 0),
        ) : receivers.register(boxAt(x))));
        distance.mockClear();
        hypot.mockClear();
        for (const x of [0, 3]) {
            receivers.setLights([lightAt(x)]);
            await advance(1);
            await advance(250);
            expect(boxes.map((box) => box?.result?.weight)).toEqual([1, 1]);
        }
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(evaluate).toHaveBeenCalledTimes(2);
        expect(distance).not.toHaveBeenCalled();
        expect(hypot).not.toHaveBeenCalled();
    } finally {
        distance.mockRestore();
        hypot.mockRestore();
        receivers.dispose();
        jest.useRealTimers();
    }
});
