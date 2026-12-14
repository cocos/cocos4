import { Vec3 } from '../../cocos/core';
import { NeuralProbeSurfaceQuality, ProbeLocalReceivers } from '../../cocos/gi/light-probe/neural/local-receivers';
import type { LocalReceiverLight } from '../../cocos/gi/light-probe/neural/local-receivers';
import type { ProbePlanarRayCount, ProbePlanarSite } from '../../cocos/gi/light-probe/neural/geometry-guide-client';
import type { ProbePoint } from '../../cocos/gi/light-probe/neural/types';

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
        for (let x = 1; x <= 6; ++x) {
            receivers.setLights([lightAt(x)]);
            await advance(50);
        }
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
