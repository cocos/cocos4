import { geometry, Mat4, Vec3 } from '../../cocos/core';
import { Director, director } from '../../cocos/game/director';
import { LightProbesData } from '../../cocos/gi/light-probe/light-probe';
import { limitProbeExtrapolation, surfaceProbeBandwidthLoss } from '../../cocos/gi/visibility/probe-visibility';
import { collectProbeSurfaceCacheSites } from '../../cocos/gi/cache/surface/surface-cache-receivers';
import { API, Device } from '../../cocos/gfx';
import { RuntimeProbeReceiver } from '../../cocos/render-scene/scene/runtime-probe-receiver';
import { Model } from '../../cocos/render-scene/scene/model';
import { makeNeuralBoxSamples } from '../../cocos/render-scene/scene/neural-box-sh';
import { getNeuralSurfacePlane, makeNeuralSurfaceSamples, NeuralSurfaceProbeSamples } from '../../cocos/render-scene/scene/neural-surface-sh';
import { UBONeuralSurfaceSH, UBOSHEnum } from '../../cocos/rendering/define';
import { MobilityMode } from '../../cocos/scene-graph/node-enum';
import type { Scene } from '../../cocos/scene-graph/scene';

const up = [0, 1, 0, 0, 1, 0];

test('only under-resolved broad planes with independent, visible interior support get a diffuse bandwidth limit', () => {
    const data = new LightProbesData();
    const layout = (size: number): void => {
        data.updateProbes([new Vec3(), new Vec3(size, 0, 0), new Vec3(0, size, 0), new Vec3(0, 0, size / 2)]);
        data.updateTetrahedrons();
    };
    layout(8); // Nominal probe spacing is 4.
    const weights = Array.from({ length: 16 }, () => ({ indices: [1, 2], weights: [0.5, 0.5] }));
    const sample = (width: number, height: number): number => surfaceProbeBandwidthLoss(
        data, new Vec3(width, 0, 0), new Vec3(0, 0, height), 3, weights,
    );
    expect(sample(18, 8)).toBe(0);
    expect(sample(24, 0.5)).toBe(0);
    const sparse = sample(24, 8);
    expect(sparse).toBeGreaterThan(0);
    expect(sparse).toBeCloseTo(sample(8, 24));
    expect(sample(100, 8)).toBeLessThanOrEqual(1 / 3);
    weights[6] = { indices: [1, 2], weights: [0.875, 0.125] };
    expect(sample(24, 8)).toBeCloseTo(sparse * 0.5);
    weights[6] = { indices: [1], weights: [1] };
    expect(sample(24, 8)).toBe(0);
    weights[6] = weights[0];
    layout(16);
    expect(sample(24, 8)).toBe(0);
    expect(sample(48, 16)).toBeCloseTo(sparse);
});

test('open model planes reuse the spare projection row and leave masks, blocked interiors and local receivers alone', () => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(8, 0, 0), new Vec3(0, 8, 0), new Vec3(0, 0, 4)]);
    data.updateTetrahedrons();
    const matrix = new Mat4();
    const shape = getNeuralSurfacePlane(new geometry.AABB(0, 0, 0, 12, 0, 4), up)!;
    const samples = makeNeuralSurfaceSamples(shape, matrix)!;
    const baked = {
        resolution: 32 as const, ids: [1, 2], blockers: [],
        weights: samples.points.map(() => ({ indices: [1, 2], weights: [0.5, 0.5] })),
        masks: [new Uint32Array(32).fill(0xff), new Uint32Array(32)],
    };
    const filter = UBONeuralSurfaceSH.BOX_PROJECTION_OFFSET;
    data.setRuntimeMovableVisibility(() => true);
    // Isolate filter eligibility from the local extrapolation bound.
    const positioned = { ...samples, points: samples.points.map(() => new Vec3(4, 4, 0)) };
    const open = new NeuralSurfaceProbeSamples(data, matrix, positioned, false, baked);
    expect(open.values[filter]).toBeGreaterThan(0);
    expect(open.values[filter + 1]).toBeCloseTo(1 - (1 - open.values[filter]) ** 3);
    expect(new Uint32Array(open.buffer)[UBONeuralSurfaceSH.PROBE_MASK_OFFSET]).toBe(0xff);
    const intersected = new NeuralSurfaceProbeSamples(data, matrix, positioned, false, { ...baked, blockers: [0, 0.5, 1, 0.5] });
    expect(intersected.values[filter]).toBe(0);
    const unsupported = new NeuralSurfaceProbeSamples(data, matrix, positioned, false,
        { ...baked, weights: baked.weights.map((sample, i) => (i === 10 ? null : sample)) });
    expect(unsupported.values[filter]).toBe(0);
    jest.spyOn(data, 'hasRuntimePlanarReceivers', 'get').mockReturnValue(true);
    const guided = new NeuralSurfaceProbeSamples(data, matrix, positioned, false, baked);
    expect(guided.values[filter]).toBe(0);
});

test('occluded neighbours cannot expand a lone donor across a room, even after a visibility change', () => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)]);
    data.updateTetrahedrons();
    const lone = { indices: [0], weights: [1] };
    const sample = (x: number): number => limitProbeExtrapolation(data, new Vec3(x), lone)!.weights[0];
    expect(sample(7)).toBe(1);
    const visibility = jest.fn(() => false);
    data.setRuntimeMovableVisibility(visibility);
    expect(sample(7)).toBeLessThan(0.6);
    expect(sample(2)).toBe(1);
    expect(visibility).toHaveBeenCalledTimes(2);
    data.setRuntimeMovableVisibility(() => true);
    expect(sample(7)).toBe(1);
});

test('corner support is local, independent of lamp updates and invalidated by new geometry', () => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(8, 0, 0), new Vec3(0, 8, 0), new Vec3(0, 0, 8)]);
    data.updateTetrahedrons();
    const enclosedFraction = jest.fn(() => 3 / 13);
    data.setRuntimeMovableVisibility(Object.assign(() => true, { enclosedFraction }));
    const sample = (x: number): number => limitProbeExtrapolation(data, new Vec3(x), { indices: [0], weights: [1] })!.weights[0];
    expect(sample(1)).toBe(1);
    expect(sample(7)).toBeLessThan(0.1);
    data.setRuntimeCoefficients(new Float32Array(4 * 27).fill(1));
    expect(sample(7)).toBeLessThan(0.1);
    expect(enclosedFraction).toHaveBeenCalledTimes(1);
    data.setRuntimeMovableVisibility(() => true);
    expect(sample(7)).toBe(1);
});

test('limits distant surviving donors without changing supported samples or the visibility cache', () => {
    const data = new LightProbesData();
    const layout = (size: number, x = 0): void => {
        data.updateProbes([new Vec3(x), new Vec3(x + size), new Vec3(x, size), new Vec3(x, 0, size)]);
        data.updateTetrahedrons();
    };
    layout(4);
    const normal = new Vec3(0, 1, 0);
    const lone = { indices: [0], weights: [1] };
    const evaluate = (p: Vec3): number => limitProbeExtrapolation(data, p, lone, normal)!.weights[0];
    const interior = { indices: [0, 1, 2, 3], weights: [0.25, 0.25, 0.25, 0.25] };
    expect(limitProbeExtrapolation(data, new Vec3(1, 1, 1), interior, normal)).toBe(interior);
    expect(limitProbeExtrapolation(data, Vec3.ZERO, null, normal)).toBeNull();
    expect(evaluate(new Vec3(2, 0, 0))).toBe(1);
    const distant = evaluate(new Vec3(0, 4, 0));
    expect(distant).toBeGreaterThan(0);
    expect(distant).toBeLessThan(evaluate(new Vec3(0, 3, 0)));
    expect(evaluate(new Vec3(0, 5, 0))).toBeLessThan(distant);
    const mixed = { indices: [0, 2], weights: [0.75, 0.25] };
    const visible = limitProbeExtrapolation(data, new Vec3(0, 4, 0), mixed, normal)!;
    expect(visible.indices).toEqual([0, 2]);
    expect(visible.weights[0]).toBeLessThan(0.75);
    expect(visible.weights[1]).toBe(0.25);
    expect(mixed.weights).toEqual([0.75, 0.25]);
    expect(lone.weights).toEqual([1]);
    // Holding the nearest neighbour fixed, losing nearby support on the other
    // axes should tighten the bound rather than increase an isolated donor.
    data.updateProbes([new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 9, 0), new Vec3(0, 0, 9)]);
    data.updateTetrahedrons();
    expect(evaluate(new Vec3(0, 4, 0))).toBeLessThan(distant);
    layout(16, 43);
    expect(evaluate(new Vec3(43, 16, 0))).toBeCloseTo(distant);
});

test('live and precomputed receivers apply the same bound exactly once across SH updates', () => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)]);
    data.updateTetrahedrons();
    const coefficients = new Float32Array(4 * 27);
    coefficients[0] = 1;
    data.setRuntimeCoefficients(coefficients);
    data.setRuntimeMovableVisibility((index) => index === 0);
    const matrix = new Mat4();
    const plane = getNeuralSurfacePlane(new geometry.AABB(1, 3, 1, 1, 0, 1), up)!;
    const shape = makeNeuralSurfaceSamples(plane, matrix)!;
    const weights = shape.points.map(() => ({ indices: [0], weights: [1] }));
    const live = new NeuralSurfaceProbeSamples(data, matrix, shape);
    const cached = new NeuralSurfaceProbeSamples(data, matrix, shape, false, {
        blockers: [], weights, resolution: 0, ids: [], masks: [],
    });
    const offset = 8 + UBOSHEnum.SH_LINEAR_CONST_R_OFFSET + 3;
    for (const intensity of [1, 2]) {
        coefficients[0] = intensity;
        data.setRuntimeCoefficients(coefficients);
        live.update(0);
        cached.update(0);
        expect(cached.values).toEqual(live.values);
        expect(cached.values[offset]).toBeGreaterThan(0);
        expect(cached.values[offset]).toBeLessThan(0.25 * intensity);
        expect(weights[0].weights).toEqual([1]);
    }
    cached.dispose();
    live.dispose();
});

test.each([API.WEBGPU, API.WEBGL2])('unoccluded runtime SH samples only large planes, without tracing masks (API %i)', (gfxAPI) => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(12, 0, 0), new Vec3(0, 12, 0), new Vec3(0, 0, 12)]);
    data.updateTetrahedrons();
    const coefficients = new Float32Array(4 * 27);
    coefficients[27] = 12; // Linear red ramp along world X.
    const masks = jest.spyOn(data, 'getRuntimeSurfaceProbeMask');
    const query = jest.spyOn(data, 'getVisibleRuntimeProbeWeightSteps');
    const readAttribute = jest.fn(() => up);
    const node = { mobility: MobilityMode.Static, worldScale: new Vec3(3, 1, 1), worldMatrix: new Mat4() };
    const bounds = new geometry.AABB(1, 0, 1, 1, 0, 1);
    const device = { gfxAPI } as Device;
    const model = Object.assign(new Model(), {
        node, _device: device, _modelBounds: bounds,
        _subModels: [{ subMesh: { mesh: { readAttribute }, subMeshIdx: 0 } }],
    });
    const receiver = new RuntimeProbeReceiver(model, device, true, () => null, jest.fn());
    function samplePlane (): NeuralSurfaceProbeSamples {
        const ready = receiver['getNeuralSurfaceSamples'](data);
        if (ready) return ready;
        for (let frame = 0; frame < 100 && data.receiverCacheStats.pending; ++frame) director.emit(Director.EVENT_AFTER_DRAW);
        return receiver['getNeuralSurfaceSamples'](data)!;
    }
    expect(receiver['getNeuralSurfaceSamples'](data)).toBeNull();
    data.setRuntimeCoefficients(coefficients);
    bounds.halfExtents.y = 1;
    expect(receiver['getNeuralSurfaceSamples'](data)).toBeNull();
    bounds.halfExtents.y = 0;
    node.worldScale.x = 1;
    expect(receiver['getNeuralSurfaceSamples'](data)).toBeNull();
    expect(readAttribute).not.toHaveBeenCalled();

    node.worldScale.x = 3;
    Mat4.fromScaling(node.worldMatrix, node.worldScale);
    const samples = samplePlane();
    samples.update(0);
    const red = 8 + UBOSHEnum.SH_LINEAR_CONST_R_OFFSET + 3;
    const row = UBONeuralSurfaceSH.GRID_SIZE * UBOSHEnum.COUNT;
    const step = samples.values[red + row];
    expect(step).toBeGreaterThan(0);
    for (let i = 0; i < UBONeuralSurfaceSH.GRID_SIZE; ++i) expect(samples.values[red + i * row]).toBeCloseTo(i * step);
    expect(masks).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(samples.values[UBONeuralSurfaceSH.MASK_PROBE_COUNT_OFFSET]).toBe(0);
    coefficients[27] *= 2;
    data.setRuntimeCoefficients(coefficients);
    expect(samples.matches(data, node.worldMatrix)).toBe(true);
    samples.update(0);
    expect(samples.values[red + row]).toBeCloseTo(2 * step);
    data.setRuntimeVisibility(() => false);
    expect(samples.matches(data, node.worldMatrix)).toBe(false);
    const blocked = samplePlane();
    blocked.update(0);
    expect(blocked.values[red + row]).toBe(0);
});

test('baked sites match the live shader grid and coarse ordering under a mirrored and sheared transform', () => {
    const matrix = new Mat4(-2, 0.3, 0.2, 0, 0.6, 1.4, -0.2, 0, 0.3, 0.5, 2, 0, 8, -3, 5, 1);
    const scene = {
        getComponentsInChildren: () => [{
            enabledInHierarchy: true,
            node: { mobility: MobilityMode.Static, worldMatrix: matrix },
            mesh: {
                struct: { primitives: [{}], minPosition: new Vec3(-1, 0, -2), maxPosition: new Vec3(1, 0, 2) },
                readAttribute: () => up,
            },
        }],
    } as unknown as Scene;
    const cached = collectProbeSurfaceCacheSites(scene, new Vec3(-10, -10, -10), new Vec3(10, 10, 10));
    const plane = getNeuralSurfacePlane(new geometry.AABB(0, 0, 0, 1, 0, 2), up)!;
    const { points, normal } = makeNeuralSurfaceSamples(plane, matrix)!;
    const site = (p: Vec3): number[] => [p.x, p.y, p.z, normal.x, normal.y, normal.z];
    expect(cached.fine).toHaveLength(UBONeuralSurfaceSH.GRID_POINTS);
    expect(cached.fine).toEqual(points.map(site));
    const center = Vec3.lerp(new Vec3(), points[0], points[15], 0.5);
    expect(cached.coarse).toEqual([points[0], points[3], points[12], points[15], center].map(site));
});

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

test('live and cached receivers preserve rim samples and upload only interior wall cuts', () => {
    const data = new LightProbesData();
    const matrix = new Mat4();
    const plane = getNeuralSurfacePlane(new geometry.AABB(0, 0, 0, 1, 0, 1), up)!;
    const shape = makeNeuralSurfaceSamples(plane, matrix)!;
    const cuts = [0, 0, 1, 0, 1, 0, 1, 1, 1, 1, 0, 1, 0, 1, 0, 0, 1 / 3, 0, 1 / 3, 1];
    data.setRuntimeMovableVisibility(Object.assign(() => false, { getSurfaceBlockers: () => cuts }));
    jest.spyOn(data, 'registerCoarsePlaneReceiver').mockReturnValue({
        revision: 1, result: { coefficients: new Float32Array([Math.PI, ...Array(14).fill(0)]), weight: 1 }, release: jest.fn(),
    });
    const baked = { blockers: cuts, weights: shape.points.map(() => null), resolution: 0 as const, ids: [], masks: [] };
    for (const cache of [undefined, baked]) {
        const receiver = new NeuralSurfaceProbeSamples(data, matrix, shape, false, cache);
        receiver.update(0);
        const { BLOCKER_COUNT_OFFSET, BLOCKERS_OFFSET, PLANAR_DIFFUSE_OFFSET } = UBONeuralSurfaceSH;
        expect(receiver.values[BLOCKER_COUNT_OFFSET]).toBe(1);
        expect(receiver.values.slice(BLOCKERS_OFFSET, BLOCKERS_OFFSET + 4)).toEqual(new Float32Array(cuts.slice(-4)));
        expect(receiver.values[PLANAR_DIFFUSE_OFFSET]).toBeCloseTo(1);
        expect(receiver.values[PLANAR_DIFFUSE_OFFSET + 8]).toBe(0);
        receiver.dispose();
    }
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
