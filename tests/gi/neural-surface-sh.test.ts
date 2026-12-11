import { geometry, Mat4, Vec3 } from '../../cocos/core';
import { LightProbesData } from '../../cocos/gi/light-probe/light-probe';
import { makeNeuralBoxSamples } from '../../cocos/render-scene/scene/neural-box-sh';
import { getNeuralSurfacePlane, makeNeuralSurfaceSamples, NeuralSurfaceProbeSamples } from '../../cocos/render-scene/scene/neural-surface-sh';
import { UBONeuralSurfaceSH, UBOSHEnum } from '../../cocos/rendering/define';

const up = [0, 1, 0, 0, 1, 0];

test('samples adjacent floor edges at identical world positions and places the samples on the exposed side', () => {
    const shape = getNeuralSurfacePlane(new geometry.AABB(0, 0, 0, 1, 0, 1), up)!;
    const left = makeNeuralSurfaceSamples(shape, Mat4.fromTranslation(new Mat4(), new Vec3(-1, 0, 0)))!;
    const right = makeNeuralSurfaceSamples(shape, Mat4.fromTranslation(new Mat4(), new Vec3(1, 0, 0)))!;
    const n = UBONeuralSurfaceSH.GRID_SIZE;
    expect(left.points.length).toBe(n * n);
    expect(left.points.slice(-n)).toEqual(right.points.slice(0, n));
    expect(left.points[0].y).toBeGreaterThan(0);
    expect(getNeuralSurfacePlane(new geometry.AABB(0, 0, 0, 1, 1, 1), up)).toBeNull();
    expect(getNeuralSurfacePlane(new geometry.AABB(0, 0, 0, 1, 0, 1), [0, 1, 0, 0, -1, 0])).toBeNull();

    const back = getNeuralSurfacePlane(new geometry.AABB(0, 0, 0, 1, 0, 1), [0, -1, 0])!;
    const bottom = makeNeuralSurfaceSamples(back, new Mat4())!;
    expect(bottom.points[0].y).toBeLessThan(0);
});

test('keeps blocked receiver samples dark and updates their visible coefficients independently', () => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)]);
    data.updateTetrahedrons();
    const coefficients = new Float32Array(4 * 27);
    for (let probe = 0; probe < 4; ++probe) coefficients[probe * 27] = 1;
    data.setRuntimeCoefficients(coefficients);
    const hasVisibility = jest.fn((_probe: number, position: Readonly<Vec3>) => position.x > 1);
    const blocker = [0, 0.5, 1, 0.5];
    const mask = new Uint32Array(UBONeuralSurfaceSH.MASK_ROWS).fill(0xff800001);
    const getMask = jest.fn(() => mask);
    data.setRuntimeMovableVisibility(Object.assign(hasVisibility, { getSurfaceBlockers: () => blocker, getSurfaceProbeMask: getMask }));

    const shape = getNeuralSurfacePlane(new geometry.AABB(1, 0.1, 1, 1, 0, 0.5), up)!;
    const matrix = new Mat4();
    const samples = new NeuralSurfaceProbeSamples(data, matrix, makeNeuralSurfaceSamples(shape, matrix)!);
    const calls = hasVisibility.mock.calls.length;
    const blocked = 8 + UBOSHEnum.SH_LINEAR_CONST_R_OFFSET + 3;
    const exposed = blocked + (UBONeuralSurfaceSH.GRID_SIZE ** 2 - 1) * UBOSHEnum.COUNT;
    samples.update(0);
    const initial = samples.values[exposed];
    expect(samples.values[blocked]).toBe(0);
    expect(initial).toBeGreaterThan(0);
    expect(samples.values[UBONeuralSurfaceSH.BLOCKER_COUNT_OFFSET]).toBe(1);
    expect(samples.values[UBONeuralSurfaceSH.MASK_PROBE_COUNT_OFFSET]).toBe(getMask.mock.calls.length);
    expect(getMask.mock.calls.length).toBeGreaterThan(0);
    expect(UBONeuralSurfaceSH.SIZE).toBeLessThanOrEqual(16384);
    expect(samples.coefficientUploadSize).toBeLessThanOrEqual(UBONeuralSurfaceSH.PROBE_MASK_OFFSET * 4);
    expect(new Uint32Array(samples.values.buffer)[UBONeuralSurfaceSH.PROBE_MASK_OFFSET]).toBe(0xff800001);

    for (let probe = 0; probe < 4; ++probe) coefficients[probe * 27] = 2;
    data.setRuntimeCoefficients(coefficients);
    expect(samples.matches(data, matrix)).toBe(true);
    samples.update(0);
    expect(samples.values[blocked]).toBe(0);
    expect(samples.values[exposed]).toBeCloseTo(2 * initial);
    expect(Array.from(samples.values.subarray(UBONeuralSurfaceSH.BLOCKERS_OFFSET, UBONeuralSurfaceSH.BLOCKERS_OFFSET + 4))).toEqual(blocker);
    expect(hasVisibility).toHaveBeenCalledTimes(calls);
    expect(getMask).toHaveBeenCalledTimes(samples.values[UBONeuralSurfaceSH.MASK_PROBE_COUNT_OFFSET]);
    data.setRuntimeMovableVisibility(() => true);
    expect(samples.matches(data, matrix)).toBe(false);
});

test('packs independent outward face samples with no probe masks on boxes', () => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)]);
    data.updateTetrahedrons();
    const coefficients = new Float32Array(4 * 27);
    for (let probe = 0; probe < 4; ++probe) coefficients[probe * 27] = 1;
    data.setRuntimeCoefficients(coefficients);
    data.setRuntimeMovableVisibility((_index, point) => point.x > 1);
    const transform = new Mat4();
    const shape = makeNeuralBoxSamples(new geometry.AABB(1, 1, 1, 0.5, 0.5, 0.5), transform)!;
    const samples = new NeuralSurfaceProbeSamples(data, transform, shape);
    samples.update(0);

    expect(samples.values[UBONeuralSurfaceSH.BOX_MODE_OFFSET]).toBe(1);
    expect(samples.values[UBONeuralSurfaceSH.MASK_PROBE_COUNT_OFFSET]).toBe(0);
    const constantRed = 8 + UBOSHEnum.SH_LINEAR_CONST_R_OFFSET + 3;
    expect(samples.values[constantRed]).toBe(0);
    expect(samples.values[constantRed + UBOSHEnum.COUNT]).toBeGreaterThan(0);
    expect(samples.coefficientUploadSize).toBe((8 + 6 * UBOSHEnum.COUNT) * 4);
});

test('uploads local irradiance independently of plane masks and clears the blend when it becomes unavailable', () => {
    const data = new LightProbesData();
    const pointCount = UBONeuralSurfaceSH.GRID_POINTS;
    const coefficients = new Float32Array(pointCount * 3);
    coefficients.set([Math.PI, Math.PI * 2, Math.PI * 3], (pointCount - 1) * 3);
    const receiver = {
        revision: 1,
        result: { coefficients, weight: 0.75 } as { coefficients: Float32Array; weight: number } | null,
        release: jest.fn(),
    };
    const register = jest.spyOn(data, 'registerLocalPlaneReceiver').mockReturnValue(receiver);
    const matrix = new Mat4();
    const plane = getNeuralSurfacePlane(new geometry.AABB(0, 0, 0, 1, 0, 1), up)!;
    const surface = makeNeuralSurfaceSamples(plane, matrix)!;
    const samples = new NeuralSurfaceProbeSamples(data, matrix, surface);
    expect(register).toHaveBeenCalledWith(surface.points, new Vec3(0, 1, 0));

    samples.update(0);
    const start = UBONeuralSurfaceSH.PLANAR_DIFFUSE_OFFSET;
    const end = UBONeuralSurfaceSH.PROBE_INDICES_OFFSET;
    expect(samples.coefficientUploadSize).toBeGreaterThanOrEqual(end * 4);
    expect(samples.values[start + 3]).toBe(0.75);
    expect(samples.values[end - 4]).toBeCloseTo(0.75);
    expect(samples.values[end - 3]).toBeCloseTo(1.5);
    expect(samples.values[end - 2]).toBeCloseTo(2.25);
    expect(samples.needsUpload).toBe(false);

    receiver.result = null;
    ++receiver.revision;
    expect(samples.needsUpload).toBe(true);
    samples.update(0);
    expect(samples.values[start + 3]).toBe(0);
    samples.dispose();
    expect(receiver.release).toHaveBeenCalledTimes(1);
});

test('upgrades coarse lighting only from reachable samples and gives detailed light priority', () => {
    const data = new LightProbesData();
    const coarse = {
        revision: 1,
        result: {
            coefficients: new Float32Array([2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0].map((x) => x * Math.PI)),
            weight: 0.5,
        },
        release: jest.fn(),
    };
    const detail = {
        revision: 1,
        result: { coefficients: new Float32Array(UBONeuralSurfaceSH.GRID_POINTS * 3).fill(4 * Math.PI), weight: 0 },
        release: jest.fn(),
    };
    jest.spyOn(data, 'registerCoarsePlaneReceiver').mockReturnValue(coarse);
    jest.spyOn(data, 'registerLocalPlaneReceiver').mockReturnValue(detail);
    jest.spyOn(data, 'getRuntimeSurfaceBlockers').mockReturnValue([0, 0.5, 1, 0.5]);
    const matrix = new Mat4();
    const plane = getNeuralSurfacePlane(new geometry.AABB(0, 0, 0, 1, 0, 1), up)!;
    const samples = new NeuralSurfaceProbeSamples(data, matrix, makeNeuralSurfaceSamples(plane, matrix)!);
    const lower = UBONeuralSurfaceSH.PLANAR_DIFFUSE_OFFSET + 5 * 4;
    const upper = UBONeuralSurfaceSH.PLANAR_DIFFUSE_OFFSET + 9 * 4;
    samples.update(0);
    expect(samples.values[lower]).toBeCloseTo(1);
    expect(samples.values[upper]).toBeCloseTo(0);
    expect(samples.values[lower + 3]).toBeCloseTo(0.5);
    expect(samples.values[upper + 3]).toBeCloseTo(0.5);
    detail.result.weight = 0.25;
    ++detail.revision;
    expect(samples.needsUpload).toBe(true);
    samples.update(0);
    expect(samples.values[lower]).toBeCloseTo(1.75);
    expect(samples.values[upper]).toBeCloseTo(1);
    expect(samples.values[lower + 3]).toBeCloseTo(0.625);
    expect(samples.values[upper + 3]).toBeCloseTo(0.625);
    samples.dispose();
    expect(coarse.release).toHaveBeenCalledTimes(1);
    expect(detail.release).toHaveBeenCalledTimes(1);
});

test('keeps global fallback where a coarse site cannot reach any donor', () => {
    const data = new LightProbesData();
    jest.spyOn(data, 'registerCoarsePlaneReceiver').mockReturnValue({
        revision: 1, result: { coefficients: new Float32Array(15).fill(Math.PI), weight: 1 }, release: jest.fn(),
    });
    jest.spyOn(data, 'getRuntimeSurfaceBlockers').mockReturnValue([0.3, 0.3, 0.4, 0.3, 0.4, 0.3, 0.4, 0.4,
        0.4, 0.4, 0.3, 0.4, 0.3, 0.4, 0.3, 0.3]);
    const matrix = new Mat4();
    const plane = getNeuralSurfacePlane(new geometry.AABB(0, 0, 0, 1, 0, 1), up)!;
    const samples = new NeuralSurfaceProbeSamples(data, matrix, makeNeuralSurfaceSamples(plane, matrix)!);
    samples.update(0);
    const start = UBONeuralSurfaceSH.PLANAR_DIFFUSE_OFFSET;
    const trapped = start + 5 * 4;
    expect(samples.values[trapped]).toBe(0);
    expect(samples.values[trapped + 3]).toBe(0);
    expect(samples.values[start]).toBeCloseTo(1);
    expect(samples.values[start + 3]).toBe(1);
});
