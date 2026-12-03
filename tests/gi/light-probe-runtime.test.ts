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
