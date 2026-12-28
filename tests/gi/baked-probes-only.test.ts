import { USE_RUNTIME_PROBES } from 'internal:constants';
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
