import { Vec3, Vec4 } from '../../cocos/core';
import { LightProbesData } from '../../cocos/gi/light-probe/light-probe';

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
