import { USE_RUNTIME_PROBES } from 'internal:constants';
import { Vec3, Vec4 } from '../../cocos/core';
import { LightProbesData } from '../../cocos/gi/light-probe/light-probe';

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
    expect(data.receiverCacheStats).toBeUndefined();
    expect(() => data.setRuntimeCoefficients(new Float32Array(4 * 27))).toThrow('geometry-probes or neural-probes');
    expect(data.getInterpolationSHCoefficients(cell, weights, vertices)).toBe(true);
    expect(vertices[0]).toEqual(location);
    data.reset();
    expect(data.empty()).toBe(true);
});
