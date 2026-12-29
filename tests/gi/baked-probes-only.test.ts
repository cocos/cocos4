import { USE_RUNTIME_PROBES } from 'internal:constants';
import { MeshRenderer } from '../../cocos/3d/framework/mesh-renderer';
import * as registry from '../../cocos/core/utils/js-typed';
import { Vec3, Vec4 } from '../../cocos/core';
import { getClassByName } from '../../cocos/core/utils/js-typed';
import { LightProbesData } from '../../cocos/gi/light-probe/light-probe';

// Exercise the same receiver substitute that ccbuild selects for baked-only builds.
jest.mock('../../cocos/gi/light-probe/receivers/probe-receivers',
    () => jest.requireActual('../../cocos/gi/light-probe/receivers/probe-receivers-empty'));

test('baked probe assets keep their class ID and serialized fields', () => {
    expect(getClassByName('cc.LightProbesData')).toBe(LightProbesData);
    expect((LightProbesData as unknown as { __values__: string[] }).__values__).toEqual(['_probes', '_tetrahedrons']);
});

test('baked probe interpolation with runtime features omitted', () => {
    expect(USE_RUNTIME_PROBES).toBe(false);
    const data = new LightProbesData();
    const probes = [new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)];
    data.updateProbes(probes);
    data.updateTetrahedrons();
    for (const [index, probe] of probes.entries()) data.probes[index].coefficients[0] = probe.clone();
    const weights = new Vec4();
    const vertices: Vec3[] = [];
    const location = new Vec3(1, 1, 1);
    const cell = data.getInterpolationWeights(location, -1, weights);
    expect(data.getInterpolationSHCoefficients(cell, weights, vertices)).toBe(true);
    expect(vertices[0]).toEqual(location);
    expect(data.hasRuntimeVisibility).toBe(false);
    expect(data.hasRuntimeCoefficients).toBe(false);
    expect(data.setRuntimeVisibility).toBeUndefined();
    expect(data.receiverCacheStats).toBeUndefined();
    expect(() => data.setRuntimeCoefficients(new Float32Array(4 * 27))).toThrow('geometry-probes or neural-probes');
    expect(data.getInterpolationSHCoefficients(cell, weights, vertices)).toBe(true);
    expect(vertices[0]).toEqual(location);
    data.reset();
    expect(data.empty()).toBe(true);
});

test('native baked-only projects skip receiver checks, including when preserved TS ignores feature flags', () => {
    const flags = jest.requireMock('internal:constants');
    const previous = flags.JSB;
    const registryLookup = jest.spyOn(registry, 'getClassByName');
    const renderer = new MeshRenderer();
    const model = { allowNeuralProbe: false };
    const getRenderMaterial = jest.fn(() => ({ effectAsset: { name: 'builtin-standard' } }));
    Object.assign(renderer, { _model: model, _mesh: { struct: { primitives: [{}] } }, getRenderMaterial });
    try {
        flags.JSB = true;
        registryLookup.mockReturnValue(undefined!);
        renderer['_updateNeuralProbeReceiver']();
        expect(getRenderMaterial).not.toHaveBeenCalled();
        expect(model.allowNeuralProbe).toBe(false);
        registryLookup.mockImplementation((name) => name === 'cc.NeuralProbeVolume' ? class {} : undefined!);
        renderer['_updateNeuralProbeReceiver']();
        expect(getRenderMaterial).toHaveBeenCalledTimes(1);
        expect(model.allowNeuralProbe).toBe(true);
    } finally {
        flags.JSB = previous;
        registryLookup.mockRestore();
    }
});
