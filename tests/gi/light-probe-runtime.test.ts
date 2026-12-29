import { Mat4, Vec3, Vec4 } from '../../cocos/core';
import { LightProbesData } from '../../cocos/gi/light-probe/light-probe';
import { createExactProbeVisibility } from '../../cocos/gi/visibility/exact-probe-visibility';
import { prepareReceiverVisibilityCache, readReceiverVisibilityCache } from '../../cocos/gi/cache/receiver/receiver-visibility-cache';
import { SH } from '../../cocos/gi/light-probe/sh';
import { Director, director } from '../../cocos/game/director';
import { API } from '../../cocos/gfx';
import type { Buffer, Device } from '../../cocos/gfx';
import { UBONeuralSurfaceSH, UBONeuralVolumeSH, UBOSHEnum } from '../../cocos/rendering/define';
import { Model } from '../../cocos/render-scene/scene/model';
import { RuntimeProbeReceiver } from '../../cocos/render-scene/scene/runtime-probe-receiver';
import { NeuralSurfacePreparation, NeuralSurfaceProbeSamples, NeuralSurfaceRefresh, SharedNeuralVolumeSH } from '../../cocos/render-scene/scene/neural-surface-sh';

test('runtime probe sampling stays on the hull across coefficient updates', () => {
    const data = new LightProbesData();
    const probes = [new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)];
    data.updateProbes(probes);
    data.updateTetrahedrons();
    const coefficients = new Float32Array(probes.length * 27);
    const weights = new Vec4();
    const samples = [
        { position: new Vec3(1, 1, 1), expected: new Vec3(1, 1, 1) },
        { position: new Vec3(1, 1, -2), expected: new Vec3(1, 1, 0) },
        { position: new Vec3(3, 3, -2), expected: new Vec3(2, 2, 0) },
        { position: new Vec3(5, -3, -2), expected: new Vec3(4, 0, 0) },
    ];

    for (const { position, expected } of samples) {
        let cell = -1;
        for (const scale of [1, 2, 3]) {
            for (const [index, probe] of probes.entries()) {
                coefficients.set([probe.x * scale, probe.y * scale, probe.z * scale], index * 27);
            }
            data.setRuntimeCoefficients(coefficients);
            cell = data.getInterpolationWeights(position, cell, weights);
            const values: Vec3[] = [];
            expect(cell).toBeGreaterThanOrEqual(0);
            expect(Math.min(weights.x, weights.y, weights.z, weights.w)).toBeGreaterThanOrEqual(0);
            expect(weights.x + weights.y + weights.z + weights.w).toBeCloseTo(1);
            expect(data.getInterpolationSHCoefficients(cell, weights, values)).toBe(true);
            expect(values[0].x).toBeCloseTo(expected.x * scale);
            expect(values[0].y).toBeCloseTo(expected.y * scale);
            expect(values[0].z).toBeCloseTo(expected.z * scale);
        }
    }
});

test('a partial runtime update preserves unchanged probe blocks and rejects invalid writes atomically', () => {
    const data = new LightProbesData();
    const probes = [new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)];
    data.updateProbes(probes);
    data.updateTetrahedrons();
    const values = new Float32Array(4 * 27).fill(1);
    data.setRuntimeCoefficients(values);
    const revision = data.revision;

    values.fill(2);
    values[3 * 27] = NaN;
    expect(() => data.updateRuntimeCoefficients(values, [0, 3])).toThrow(RangeError);
    expect(data.revision).toBe(revision);

    data.updateRuntimeCoefficients(values, [1]);
    expect(data.revision).toBe(revision + 1);
    const weights = new Vec4();
    const sampled: Vec3[] = [];
    for (const [index, probe] of probes.entries()) {
        const cell = data.getInterpolationWeights(probe, -1, weights);
        expect(data.getInterpolationSHCoefficients(cell, weights, sampled)).toBe(true);
        expect(sampled[0].x).toBe(index === 1 ? 2 : 1);
    }
});

test('automatic visibility filters movable receivers and preserves explicit baked visibility', () => {
    const data = new LightProbesData();
    const probes = [new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)];
    data.updateProbes(probes);
    data.updateTetrahedrons();
    const values = new Float32Array(probes.length * 27);
    values[27] = 4;
    data.setRuntimeCoefficients(values);

    const position = new Vec3(1, 1, 1);
    const weights = new Vec4();
    const cell = data.getInterpolationWeights(position, -1, weights);
    const coefficients: Vec3[] = [];
    expect(data.getInterpolationSHCoefficients(cell, weights, coefficients)).toBe(true);
    expect(coefficients[0].x).toBeCloseTo(1);

    const movableQuery = (index: number): boolean => index !== 1;
    const revision = data.revision;
    const visibilityRevision = data.runtimeVisibilityRevision;
    data.setRuntimeMovableVisibility(movableQuery);
    data.setRuntimeMovableVisibility(movableQuery);
    expect(data.revision).toBe(revision + 1);
    expect(data.runtimeVisibilityRevision).toBe(visibilityRevision + 1);
    expect(data.hasRuntimeVisibility).toBe(false);
    expect(data.hasRuntimeMovableVisibility).toBe(true);
    expect(data.getVisibleRuntimeProbeWeights(position, cell, weights)).toBeNull();
    expect(data.getInterpolationSHCoefficients(cell, weights, coefficients)).toBe(true);
    expect(coefficients[0].x).toBeCloseTo(1);

    const movable = data.getVisibleRuntimeProbeWeights(position, cell, weights, true);
    expect(movable?.indices).not.toContain(1);
    expect(movable?.weights.reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1);
    expect(data.getVisibleRuntimeSHCoefficients(movable, coefficients)).toBe(true);
    expect(coefficients[0].x).toBeCloseTo(0);

    data.setRuntimeVisibility((index) => index === 1);
    const baked = { indices: [1], weights: [1] };
    expect(data.getVisibleRuntimeProbeWeights(position, cell, weights)).toEqual(baked);
    expect(data.getVisibleRuntimeProbeWeights(position, cell, weights, true)).toEqual(baked);

    data.updateProbes(probes);
    expect(data.hasRuntimeVisibility).toBe(false);
    expect(data.hasRuntimeMovableVisibility).toBe(false);
});

test('surface receivers share one packed probe block and invalidate it after ringing or SH changes', () => {
    const data = new LightProbesData();
    const probes = [new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)];
    data.updateProbes(probes);
    data.updateTetrahedrons();
    const values = Float32Array.from({ length: probes.length * 27 }, (_, i) => Math.sin(i));
    data.setRuntimeCoefficients(values);
    data.setRuntimeMovableVisibility((index) => index === 1);
    const shape = { points: Array.from({ length: 6 }, (_, index) => new Vec3(0.5 + index / 20, 1, 1)), projection: new Float32Array(12) };
    const receivers = [new NeuralSurfaceProbeSamples(data, new Mat4(), shape), new NeuralSurfaceProbeSamples(data, new Mat4(), shape)];
    const sample = jest.spyOn(data, 'getVisibleRuntimeSHCoefficients');

    function expectPacked (ringing: number, expectedLookups: number): void {
        sample.mockClear();
        for (const receiver of receivers) receiver.update(ringing);
        expect(sample).toHaveBeenCalledTimes(expectedLookups);
        const coefficients: Vec3[] = [];
        expect(data.getVisibleRuntimeSHCoefficients({ indices: [1], weights: [1] }, coefficients)).toBe(true);
        SH.reduceRinging(coefficients, ringing);
        const expected = new Float32Array(UBOSHEnum.COUNT);
        SH.updateUBOData(expected, 0, coefficients);
        for (const receiver of receivers) {
            for (let face = 0; face < shape.points.length; ++face) {
                const offset = 8 + face * UBOSHEnum.COUNT;
                expect(receiver.values.subarray(offset, offset + expected.length)).toEqual(expected);
            }
        }
    }

    expectPacked(0, 1);
    expectPacked(0, 0);
    expectPacked(0.2, 1);
    values[27] = 4;
    data.updateRuntimeCoefficients(values, [1]);
    expectPacked(0.2, 1);
    data.setRuntimeCoefficients(null);
    for (const receiver of receivers) {
        receiver.update(0.2);
        expect(receiver.values.subarray(8, 8 + 6 * UBOSHEnum.COUNT).every((coefficient) => coefficient === 0)).toBe(true);
    }
    sample.mockRestore();
});

test('receiver SH tables upload once per volume revision and release with their last receiver', () => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)]);
    const coefficients = Float32Array.from({ length: 4 * 27 }, (_, i) => i * 0.003);
    data.setRuntimeCoefficients(coefficients);
    const upload = jest.fn();
    const destroy = jest.fn();
    const createBuffer = jest.fn(() => ({ update: upload, destroy }));
    const device = { gfxAPI: API.WEBGL2, createBuffer } as unknown as Device;
    const first = SharedNeuralVolumeSH.acquire(data, device);
    const second = SharedNeuralVolumeSH.acquire(data, device);
    expect(first).toBe(second);
    first.update(0);
    second.update(0);
    expect(createBuffer).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
    const [bytes, size] = upload.mock.calls[0];
    expect(size).toBe(4 * UBOSHEnum.SIZE);
    const output = new Float32Array(bytes);
    const expected = new Float32Array(UBOSHEnum.COUNT);
    const sample: Vec3[] = [];
    expect(data.getVisibleRuntimeSHCoefficients({ indices: [1], weights: [1] }, sample)).toBe(true);
    SH.updateUBOData(expected, 0, sample);
    expect(output.slice(UBOSHEnum.COUNT, UBOSHEnum.COUNT * 2)).toEqual(expected);

    data.setRuntimeCoefficients(coefficients.fill(0.25));
    second.update(0);
    first.update(0);
    second.update(0.5);
    expect(upload).toHaveBeenCalledTimes(3);
    first.release();
    expect(destroy).not.toHaveBeenCalled();
    second.release();
    expect(destroy).toHaveBeenCalledTimes(1);
});

test('only empty shared probes bypass visibility, including after a partial coefficient update', () => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)]);
    const coefficients = new Float32Array(4 * 27);
    coefficients[27 + 26] = 1e-12; // Only the last, blue, second-order term is nonzero.
    coefficients[54] = -1;
    data.setRuntimeCoefficients(coefficients);
    const upload = jest.fn();
    const device = { gfxAPI: API.WEBGL2, createBuffer: () => ({ update: upload, destroy: jest.fn() }) } as unknown as Device;
    const table = SharedNeuralVolumeSH.acquire(data, device);
    const flags = (): number[] => {
        table.update(0);
        const values = new Float32Array(upload.mock.calls[upload.mock.calls.length - 1][0]);
        return [1, 2, 3, 4].map((i) => values[i * UBOSHEnum.COUNT - 1]);
    };
    expect(flags()).toEqual([-1, 0, 0, -1]);
    coefficients[0] = 0.01;
    coefficients[27 + 26] = 0;
    data.updateRuntimeCoefficients(coefficients, [0, 1]);
    expect(flags()).toEqual([0, -1, 0, -1]);
    table.release();
});

test('receiver SH sharing checks the resolved passes and their local binding', () => {
    const model = new Model();
    const receiver = new RuntimeProbeReceiver(model, {} as Device, true, () => null, jest.fn());
    const pass = (names: string[]) => ({ shaderInfo: { builtins: { locals: { blocks: names.map((name) => ({ name })) } } } });
    const surface = UBONeuralSurfaceSH.NAME;
    const shared = UBONeuralVolumeSH.NAME;
    const bindings = [{ binding: UBONeuralSurfaceSH.BINDING }, { binding: UBONeuralVolumeSH.BINDING }];
    const subModel = { descriptorSet: { layout: { bindings } }, passes: [pass([surface, shared]), pass([])] };
    model.subModels.push(subModel as unknown as Model['subModels'][number]);
    expect(receiver['hasSharedSurfaceShader']()).toBe(true);
    expect(receiver['hasSharedSurfaceShader'](true)).toBe(false);
    const info = subModel.passes[0].shaderInfo;
    Object.assign(info, { defines: [{ name: 'CC_USE_SHARED_NEURAL_LOCAL_BLEND' }] });
    expect(receiver['hasSharedSurfaceShader'](true)).toBe(true);
    Object.assign(info, { defines: [] });
    expect(receiver['hasSharedSurfaceShader'](true)).toBe(false);

    subModel.passes.push(pass([surface]));
    expect(receiver['hasSharedSurfaceShader']()).toBe(false);
    subModel.passes.pop();
    bindings.pop();
    expect(receiver['hasSharedSurfaceShader']()).toBe(false);
});

test('shared receiver cells merge repeated donors and keep mask slots independent of probe indices', () => {
    const data = new LightProbesData();
    const mask = Uint32Array.from({ length: 32 }, (_, i) => i % 2 ? 0x80000000 : 0xffffffff);
    const weights = Array.from({ length: 16 }, (_, i) => (i === 0 ? null : { indices: [7, 42], weights: [0.25, 0.75] }));
    const surface = new NeuralSurfaceProbeSamples(data, new Mat4(), {
        points: Array.from({ length: 16 }, () => new Vec3()),
        edgeU: new Vec3(1, 0, 0), edgeV: new Vec3(0, 0, 1), normal: new Vec3(0, 1, 0), projection: new Float32Array(8),
    }, false, { weights, resolution: 32, ids: [42, 7], masks: [mask, mask], blockers: [] });
    const update = jest.fn();
    surface.uploadSharedLayout({ gfxAPI: API.WEBGL2 } as Device, { update } as unknown as Buffer);
    const [bytes] = update.mock.calls[0];
    const buffer = new Float32Array(bytes);
    const { PROBE_INDICES_OFFSET, PROBE_WEIGHTS_OFFSET, SHARED_MASK_SLOTS_OFFSET, PROBE_MASK_OFFSET, PROBE_SH_OFFSET } = UBONeuralSurfaceSH;
    expect(Array.from(buffer.slice(PROBE_INDICES_OFFSET, PROBE_INDICES_OFFSET + 8))).toEqual([0, 0, 0, 0, 7, 42, 0, 0]);
    expect(Array.from(buffer.slice(PROBE_WEIGHTS_OFFSET + 4, PROBE_WEIGHTS_OFFSET + 8))).toEqual([0.25, 0.75, 0, 0]);
    expect(Array.from(buffer.slice(SHARED_MASK_SLOTS_OFFSET + 4, SHARED_MASK_SLOTS_OFFSET + 8))).toEqual([1, 0, 0, 0]);
    expect(new Uint32Array(bytes, PROBE_MASK_OFFSET * 4, 32)).toEqual(mask);
    expect(Array.from(surface.values.slice(PROBE_INDICES_OFFSET + 4, PROBE_INDICES_OFFSET + 8))).toEqual([1, 0, 0, 0]);
    // The first cell uses sites 0, 1, 4 and 5. All but the empty first corner use the same two donors.
    expect(Array.from(buffer.slice(PROBE_SH_OFFSET, PROBE_SH_OFFSET + 8))).toEqual([0, 0.25, 0.25, 0.25, 0, 0.75, 0.75, 0.75]);
    const ids = PROBE_SH_OFFSET + 144 * 4;
    expect(Array.from(buffer.slice(ids, ids + 2))).toEqual([7 + 2 * 128, 42 + 128]);
    const counts = PROBE_SH_OFFSET + 180 * 4;
    expect(Array.from(buffer.slice(counts, counts + 9))).toEqual(Array(9).fill(2));
    surface.dispose();
});

test('shared receiver cells omit fully blocked donors and skip masks for fully visible donors', () => {
    const weights = Array.from({ length: 16 }, () => ({ indices: [127, 5], weights: [0.25, 0.75] }));
    const surface = new NeuralSurfaceProbeSamples(new LightProbesData(), new Mat4(), {
        points: Array.from({ length: 16 }, () => new Vec3()),
        edgeU: new Vec3(1, 0, 0), edgeV: new Vec3(0, 0, 1), normal: new Vec3(0, 1, 0), projection: new Float32Array(8),
    }, false, { weights, resolution: 64, ids: [5, 127], masks: [new Uint32Array(128).fill(0xffffffff), new Uint32Array(128)], blockers: [] });
    const update = jest.fn();
    surface.uploadSharedLayout({ gfxAPI: API.WEBGL2 } as Device, { update } as unknown as Buffer);
    const metadata = new Float32Array(update.mock.calls[0][0]).subarray(UBONeuralSurfaceSH.PROBE_SH_OFFSET);
    for (let cell = 0; cell < 9; ++cell) {
        expect(metadata[180 * 4 + cell]).toBe(1);
        expect(metadata[144 * 4 + cell * 16]).toBe(127);
        expect(Array.from(metadata.slice(cell * 64, cell * 64 + 4))).toEqual([0.25, 0.25, 0.25, 0.25]);
    }
    surface.dispose();
});

test.each([32, 64] as const)('shared visibility retains the full filtered footprint of each %i-wide mask', (resolution) => {
    const weights = Array.from({ length: 16 }, () => ({ indices: [127, 5], weights: [0.25, 0.75] }));
    const shape = {
        points: Array.from({ length: 16 }, () => new Vec3()),
        edgeU: new Vec3(1, 0, 0), edgeV: new Vec3(0, 0, 1), normal: new Vec3(0, 1, 0), projection: new Float32Array(8),
    };
    // Enumerate the taps independently from the CPU word masks, including
    // the outer clamped edges, the grid seams and the 64-wide word boundary.
    const cells = Array.from({ length: 3 }, () => new Set<number>());
    for (let step = 0; step <= resolution * 12; ++step) {
        const uv = step / (resolution * 12);
        const lower = Math.floor(uv * resolution - 0.5);
        const cell = cells[Math.min(2, Math.floor(3 * uv))];
        for (let tap = -1; tap <= 2; ++tap) {
            cell.add(Math.max(0, Math.min(resolution - 1, lower + tap)));
        }
    }
    for (let x = 0; x < resolution; ++x) {
        const y = (x * 7) % resolution;
        const sparse = new Uint32Array(resolution * resolution / 32);
        sparse[(y * resolution + x) >>> 5] = 1 << (x % 32);
        const dense = sparse.map((bits) => ~bits);
        const surface = new NeuralSurfaceProbeSamples(new LightProbesData(), new Mat4(), shape, false, {
            weights, resolution, ids: [5, 127], masks: [dense, sparse], blockers: [],
        });
        const update = jest.fn();
        surface.uploadSharedLayout({ gfxAPI: API.WEBGL2 } as Device, { update } as unknown as Buffer);
        const metadata = new Float32Array(update.mock.calls[0][0]).subarray(UBONeuralSurfaceSH.PROBE_SH_OFFSET);
        for (let cell = 0; cell < 9; ++cell) {
            const touches = cells[cell % 3].has(x) && cells[Math.floor(cell / 3)].has(y);
            const start = 144 * 4 + cell * 16;
            const count = metadata[180 * 4 + cell];
            expect(Array.from(metadata.slice(start, start + count))).toEqual(touches ? [127 + 2 * 128, 5 + 128] : [127]);
        }
        surface.dispose();
    }
});

test('shared receiver cells keep all sixteen distinct donors when four corners do not overlap', () => {
    const weights = Array.from({ length: 16 }, (_, site) => ({
        indices: [4 * site, 4 * site + 1, 4 * site + 2, 4 * site + 3], weights: [0.25, 0.25, 0.25, 0.25],
    }));
    const surface = new NeuralSurfaceProbeSamples(new LightProbesData(), new Mat4(), {
        points: Array.from({ length: 16 }, () => new Vec3()),
        edgeU: new Vec3(1, 0, 0), edgeV: new Vec3(0, 0, 1), normal: new Vec3(0, 1, 0), projection: new Float32Array(8),
    }, false, { weights, resolution: 0, ids: [], masks: [], blockers: [] });
    const update = jest.fn();
    surface.uploadSharedLayout({ gfxAPI: API.WEBGL2 } as Device, { update } as unknown as Buffer);
    const metadata = new Float32Array(update.mock.calls[0][0]).subarray(UBONeuralSurfaceSH.PROBE_SH_OFFSET);
    const lastCell = 8;
    expect(metadata[180 * 4 + lastCell]).toBe(16);
    const ids = 144 * 4 + lastCell * 16;
    expect(Array.from(metadata.slice(ids, ids + 16))).toEqual([40, 41, 42, 43, 44, 45, 46, 47, 56, 57, 58, 59, 60, 61, 62, 63]);
    const lastDonor = (lastCell * 16 + 15) * 4;
    expect(Array.from(metadata.slice(lastDonor, lastDonor + 4))).toEqual([0, 0, 0, 0.25]);
    surface.dispose();
});

test('the scene frame budget publishes complete surface data and discards obsolete visibility work', () => {
    const data = new LightProbesData();
    const probes = [new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)];
    data.updateProbes(probes);
    data.updateTetrahedrons();
    data.setRuntimeCoefficients(Float32Array.from({ length: probes.length * 27 }, (_, i) => Math.sin(i)));
    const geometry = {
        bounds: new Float32Array([-8, -8, -8, 8, 8, 8]),
        links: new Int32Array([0, 1, -1, -1]),
        triangles: new Float32Array([0, 0.1, 0, 2, 2, 0, 1, 0, 2]),
        surfaceBias: 0.001,
    };
    const points = Array.from({ length: 16 }, (_, index) => new Vec3(index % 4, 0.035, Math.floor(index / 4)));
    const samples = { points, normal: new Vec3(0, 1, 0), edgeU: new Vec3(3, 0, 0), edgeV: new Vec3(0, 0, 3), projection: new Float32Array(8) };
    const matrix = new Mat4();
    data.setRuntimeMovableVisibility(createExactProbeVisibility(probes, geometry));
    const reference = new NeuralSurfaceProbeSamples(data, matrix, samples);
    reference.update(0.1);
    data.setRuntimeMovableVisibility(createExactProbeVisibility(probes, geometry));
    const deferred = new NeuralSurfacePreparation(data, matrix, () => samples);
    let time = 0;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => ++time);
    try {
        expect(deferred.take()).toBeNull();
        director.emit(Director.EVENT_AFTER_DRAW);
        expect(deferred.take()).toBeNull();
        let completed: NeuralSurfaceProbeSamples | null = null;
        for (let frame = 0; frame < 1000 && !completed; ++frame) {
            director.emit(Director.EVENT_AFTER_DRAW);
            completed = deferred.take();
        }
        expect(completed).not.toBeNull();
        completed!.update(0.1);
        expect(new Uint32Array(completed!.buffer)).toEqual(new Uint32Array(reference.buffer));
        completed!.dispose();

        const stale = new NeuralSurfacePreparation(data, matrix, () => samples);
        director.emit(Director.EVENT_AFTER_DRAW);
        data.setRuntimeMovableVisibility(null);
        director.emit(Director.EVENT_AFTER_DRAW);
        expect(stale.matches(data, matrix)).toBe(false);
        expect(stale.take()).toBeNull();
        stale.cancel();
    } finally {
        deferred.cancel();
        clock.mockRestore();
    }
});

test('budgeted surface preparation looks up cached masks after draw and avoids runtime visibility work', () => {
    const data = new LightProbesData();
    const matrix = new Mat4();
    const samples = {
        points: Array.from({ length: 16 }, () => new Vec3()),
        projection: new Float32Array(8),
        edgeU: new Vec3(1, 0, 0), edgeV: new Vec3(0, 0, 1), normal: new Vec3(0, 1, 0),
    };
    const baked = {
        weights: Array.from({ length: 16 }, () => ({ indices: [1], weights: [1] })),
        resolution: 32 as const, ids: [1], masks: [new Uint32Array(32).fill(0x80000000)], blockers: [0.5, 0, 0.5, 1],
    };
    const lookup = jest.spyOn(data, 'getBakedReceiverVisibility').mockReturnValue(baked);
    const trace = jest.spyOn(data, 'getRuntimeSurfaceBlockerSteps');
    const deferred = new NeuralSurfacePreparation(data, matrix, () => samples, true);
    const cancelled = new NeuralSurfacePreparation(data, matrix, () => samples, true);
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    try {
        expect(lookup).not.toHaveBeenCalled();
        cancelled.cancel();
        director.emit(Director.EVENT_AFTER_DRAW);
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(trace).not.toHaveBeenCalled();
        const receiver = deferred.take();
        expect(receiver).not.toBeNull();
        const direct = new NeuralSurfaceProbeSamples(data, matrix, samples, false, baked);
        expect(new Uint32Array(receiver!.buffer)).toEqual(new Uint32Array(direct.buffer));
        receiver!.dispose();
        direct.dispose();
    } finally {
        lookup.mockRestore();
        trace.mockRestore();
        clock.mockRestore();
        deferred.cancel();
        cancelled.cancel();
    }
});

test('surface donors can prepare before SH arrives and drop their old coefficients when SH is cleared', () => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(3, 0, 0), new Vec3(0, 3, 0), new Vec3(0, 0, 3)]);
    data.updateTetrahedrons();
    data.setRuntimeMovableVisibility(Object.assign(() => true, {
        getSurfaceProbeMask: (): Uint32Array => new Uint32Array(32),
    }));
    const points = Array.from({ length: 16 }, () => new Vec3(0.1, 0.1, 0.1));
    const surface = new NeuralSurfaceProbeSamples(data, new Mat4(), {
        points, projection: new Float32Array(8), edgeU: new Vec3(1, 0, 0), edgeV: new Vec3(0, 0, 1), normal: new Vec3(0, 1, 0),
    });
    const donors = surface.values.subarray(UBONeuralSurfaceSH.PROBE_SH_OFFSET, UBONeuralSurfaceSH.PROBE_MASK_OFFSET);
    expect(donors.some((value) => value !== 0)).toBe(false);
    data.setRuntimeCoefficients(new Float32Array(4 * 27).fill(0.2));
    surface.update(0);
    expect(donors.some((value) => value !== 0)).toBe(true);
    data.setRuntimeCoefficients(null);
    surface.update(0);
    expect(donors.some((value) => value !== 0)).toBe(false);
    surface.dispose();
});

test('receiver SH updates keep old values while queued and publish only the latest data within the frame quota', () => {
    let revision = 1;
    let time = 0;
    const updated: [number, number][] = [];
    const jobs = Array.from({ length: 7 }, (_, index) => new NeuralSurfaceRefresh(() => {
        updated.push([index, revision]);
        time += 0.75;
    }));
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => time);
    try {
        jobs.forEach((job, index) => job.enqueue(index > 1));
        revision = 2;
        jobs[2].enqueue(true);
        jobs[6].cancel();
        expect(updated).toEqual([]);
        director.emit(Director.EVENT_AFTER_DRAW);
        expect(updated).toEqual([[2, 2], [3, 2], [4, 2], [0, 2]]);
        revision = 3;
        director.emit(Director.EVENT_AFTER_DRAW);
        expect(updated).toEqual([[2, 2], [3, 2], [4, 2], [0, 2], [5, 3], [1, 3]]);
        expect(jobs.every((job) => !job.isQueued && !job.isFlushing)).toBe(true);
    } finally {
        jobs.forEach((job) => job.cancel());
        clock.mockRestore();
    }
});

test('a slow receiver consumes its frame allowance without starving background requests', () => {
    let time = 0;
    const order: number[] = [];
    const jobs = Array.from({ length: 5 }, (_, index) => new NeuralSurfaceRefresh(() => {
        order.push(index);
        time += 5;
    }));
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => time);
    try {
        jobs.forEach((job, index) => job.enqueue(index > 0));
        for (let frame = 0; frame < 5; ++frame) {
            director.emit(Director.EVENT_AFTER_DRAW);
            expect(order).toHaveLength(frame + 1);
        }
        expect(order).toEqual([1, 2, 3, 0, 4]);
    } finally {
        jobs.forEach((job) => job.cancel());
        clock.mockRestore();
    }
});

test('precompiled receiver data requires exact geometry, probe topology, and world samples', async () => {
    const data = new LightProbesData();
    const probes = [new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)];
    data.updateProbes(probes);
    data.updateTetrahedrons();
    data.setRuntimeCoefficients(Float32Array.from({ length: probes.length * 27 }, (_, i) => Math.sin(i)));
    const positions = data.probes.map(({ position }) => position);
    const shape = { points: Array.from({ length: 6 }, (_, index) => new Vec3(0.5 + index / 20, 1, 1)), projection: new Float32Array(12) };
    const geometry = {
        bounds: new Float32Array([-8, -8, -8, 8, 8, 8]),
        links: new Int32Array([0, 1, -1, -1]),
        triangles: new Float32Array([0, 0.1, 0, 2, 2, 0, 1, 0, 2]),
        surfaceBias: 0.001,
    };
    const packed = [geometry.bounds, geometry.links, geometry.triangles];
    const raw = new ArrayBuffer(40 + packed.reduce((sum, array) => sum + array.byteLength, 0) + positions.length * 24
        + data.tetrahedrons.length * 32 + 4 + shape.points.length * 34 + 4);
    const view = new DataView(raw);
    const bytes = new Uint8Array(raw);
    view.setUint32(0, 0x5253504e, true);
    view.setUint32(4, 1, true);
    view.setUint32(8, 1, true);
    for (const [i, array] of packed.entries()) view.setUint32(12 + i * 4, array.length, true);
    view.setUint32(24, positions.length, true);
    view.setUint32(28, data.tetrahedrons.length, true);
    view.setFloat64(32, geometry.surfaceBias, true);
    let offset = 40;
    for (const array of packed) {
        bytes.set(new Uint8Array(array.buffer), offset);
        offset += array.byteLength;
    }
    const writePoints = (points: readonly Vec3[]): void => {
        for (const { x, y, z } of points) {
            for (const coordinate of [x, y, z]) {
                view.setFloat64(offset, coordinate, true);
                offset += 8;
            }
        }
    };
    writePoints(positions);
    for (const { vertex0, vertex1, vertex2, vertex3, neighbours } of data.tetrahedrons) {
        for (const value of [vertex0, vertex1, vertex2, vertex3, ...neighbours]) {
            view.setInt32(offset, value, true);
            offset += 4;
        }
    }
    view.setUint8(offset, 2); // One box, without planar blockers or masks.
    offset += 4;
    writePoints(shape.points);
    for (const point of shape.points) {
        view.setUint8(offset++, 1);
        view.setUint8(offset++, 1);
        view.setFloat64(offset, 1, true);
        offset += 8;
    }
    expect(offset).toBe(raw.byteLength - 4);
    let checksum = 0x811c9dc5;
    for (let i = 0; i < offset; ++i) checksum = Math.imul(checksum ^ bytes[i], 0x01000193);
    view.setUint32(offset, checksum >>> 0, true);

    const lookup = readReceiverVisibilityCache(raw, positions, geometry)!;
    const baked = lookup(shape, data.tetrahedrons)!;
    expect(baked.weights).toHaveLength(6);
    expect(lookup({ ...shape, points: [new Vec3(), ...shape.points.slice(1)] }, data.tetrahedrons)).toBeUndefined();
    expect(lookup(shape, [...data.tetrahedrons].reverse())).toBeUndefined();
    expect(readReceiverVisibilityCache(raw, [...positions].reverse(), geometry)).toBeUndefined();
    const changed = { ...geometry, triangles: geometry.triangles.slice() };
    changed.triangles[0] += 0.1;
    expect(readReceiverVisibilityCache(raw, positions, changed)).toBeUndefined();
    const corrupted = raw.slice(0);
    new Uint8Array(corrupted)[100] ^= 0x80;
    expect(readReceiverVisibilityCache(corrupted, positions, geometry)).toBeUndefined();
    const container = raw.slice(0, 12);
    new DataView(container).setUint32(4, 4, true);
    const scratch = raw.slice(0);
    const unpack = jest.fn(async () => scratch);
    expect(await prepareReceiverVisibilityCache(container, async () => { throw new Error('cancelled'); })).toBeUndefined();
    const [firstKey, secondKey] = await Promise.all([
        prepareReceiverVisibilityCache(container, unpack),
        prepareReceiverVisibilityCache(container, unpack),
    ]);
    expect(firstKey).toBe(container);
    expect(secondKey).toBe(firstKey);
    new Uint8Array(scratch).fill(0);
    expect(await prepareReceiverVisibilityCache(container, unpack)).toBe(firstKey);
    expect(unpack).toHaveBeenCalledTimes(1);
    expect(readReceiverVisibilityCache(container, positions, geometry)!(shape, data.tetrahedrons)).toEqual(baked);
    expect(readReceiverVisibilityCache(container, positions, changed)).toBeUndefined();

    data.setRuntimeMovableVisibility((index) => index === 1);
    const reference = new NeuralSurfaceProbeSamples(data, new Mat4(), shape);
    const first = new NeuralSurfaceProbeSamples(data, new Mat4(), shape, false, baked);
    reference.update(0.1);
    first.update(0.1);
    expect(new Uint32Array(first.buffer)).toEqual(new Uint32Array(reference.buffer));
});

test('shared blocker lists preserve order at boundaries, empty cells and maximum segment count', () => {
    const { PROBE_SH_OFFSET, MAX_BLOCKERS } = UBONeuralSurfaceSH;
    const weights = Array.from({ length: 16 }, () => ({ indices: [1], weights: [1] }));
    const surface = new NeuralSurfaceProbeSamples(new LightProbesData(), new Mat4(), {
        points: Array.from({ length: 16 }, () => new Vec3()),
        edgeU: new Vec3(1, 0, 0), edgeV: new Vec3(0, 0, 1), normal: new Vec3(0, 1, 0), projection: new Float32Array(8),
    }, false, { weights, resolution: 32, ids: [1], masks: [new Uint32Array(32).fill(0xffffffff)], blockers: [] });
    const update = jest.fn();
    const counts = 183 * 4;
    const ids = 186 * 4;
    function pack (segments: number[][]): Float32Array {
        surface.values[UBONeuralSurfaceSH.BLOCKER_COUNT_OFFSET] = segments.length;
        surface.values.set(([] as number[]).concat(...segments), UBONeuralSurfaceSH.BLOCKERS_OFFSET);
        surface.uploadSharedLayout({ gfxAPI: API.WEBGL2 } as Device, { update } as unknown as Buffer);
        return new Float32Array(update.mock.calls[update.mock.calls.length - 1][0]).subarray(PROBE_SH_OFFSET);
    }
    const boundary = 1 / 3 + 0.000009;
    const list = pack([[0.89, 0.87, 0.9, 0.8], [boundary, 0.12, boundary, 0.2], [0.01, 0.02, 0.2, 0.2]]);
    expect(Array.from(list.slice(counts, counts + 9))).toEqual([3, 2, 1, 1, 1, 1, 1, 1, 2]);
    expect(Array.from(list.slice(ids, ids + 2))).toEqual([1, 2]);
    expect(list[ids + MAX_BLOCKERS]).toBe(1);
    expect(list[ids + 8 * MAX_BLOCKERS]).toBe(0);
    const all = pack(Array.from({ length: MAX_BLOCKERS }, () => [0.01, 0.01, 0.99, 0.99]));
    for (let cell = 0; cell < 9; ++cell) {
        expect(all[counts + cell]).toBe(MAX_BLOCKERS + 1);
        const start = ids + cell * MAX_BLOCKERS;
        expect(Array.from(all.slice(start, start + MAX_BLOCKERS))).toEqual(Array.from({ length: MAX_BLOCKERS }, (_, i) => i));
    }
    const empty = pack([]);
    expect(Array.from(empty.slice(counts, counts + 9))).toEqual(Array(9).fill(1));
    expect(PROBE_SH_OFFSET + ids + 9 * MAX_BLOCKERS).toBeLessThanOrEqual(UBONeuralSurfaceSH.PROBE_MASK_OFFSET);
    surface.dispose();
});
