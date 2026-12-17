const assert = require('node:assert/strict');
const test = require('node:test');

const source = '../../cocos/gi/light-probe/neural/';

function dividingWall(twoSided) {
    return {
        positions: Float32Array.of(0, 0, -4, 0, 3, -4, 0, 3, 4, 0, 0, -4, 0, 3, 4, 0, 0, 4),
        albedos: new Float32Array(6).fill(0.5),
        twoSided: new Uint8Array(2).fill(twoSided ? 1 : 0),
        lightDomain: { min: [-8, 0, -4], max: [8, 3, 4] },
    };
}

test('receiver witnesses keep opposite wall faces and their visible probe weights separate', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { sampleProbeCorrectionReceivers } = await import(source + 'auto-probe-correction-receivers.mjs');
    const snapshot = dividingWall(true);
    const proxy = buildTriangleProxy(snapshot);
    const positions = [[-0.2, 1, -1.5], [-0.3, 2, 1], [-0.25, 1, 0], [-0.3, 2.5, 0.3], [7, 1, 0]];
    const samples = sampleProbeCorrectionReceivers(snapshot, proxy, positions, 24);
    assert.equal(samples.length, 24);
    assert.deepEqual(samples, sampleProbeCorrectionReceivers(snapshot, proxy, positions, 24));
    assert.ok(Math.abs(samples.reduce((sum, { areaWeight }) => sum + areaWeight, 0) - 1) < 1e-12);

    const positive = samples.filter(({ normal }) => normal[0] > 0);
    const negative = samples.filter(({ normal }) => normal[0] < 0);
    assert.ok(positive.length && negative.length);
    for (const { position, normal, indices, weights, areaWeight } of samples) {
        assert.ok(Math.abs(position[0] - normal[0] * 0.035) < 1e-12 && areaWeight > 0);
        assert.ok(Math.abs(weights.reduce((sum, weight) => sum + weight, 0) - 1) < 1e-12);
        assert.ok(indices.every((index) => !proxy.occluded(position, positions[index])));
    }
    for (const { indices, weights } of positive) {
        assert.deepEqual(indices, [4], 'The near probes are behind the wall, so use the only visible fallback.');
        assert.deepEqual(weights, [1]);
    }
    assert.ok(negative.every(({ indices }) => indices.every((index) => index < 4)));
});

test('receiver witnesses omit unsupported faces and separate a floor from narrow walls', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { sampleProbeCorrectionReceivers } = await import(source + 'auto-probe-correction-receivers.mjs');
    const wall = dividingWall(false);
    assert.deepEqual(sampleProbeCorrectionReceivers(wall, buildTriangleProxy(wall), [[-1, 1, 0]], 12), []);

    const floor = [-60, 0, -60, -60, 0, 60, 60, 0, 60, -60, 0, -60, 60, 0, 60, 60, 0, -60];
    const snapshot = {
        ...wall,
        positions: Float32Array.from([...floor, ...wall.positions]),
        albedos: new Float32Array(12).fill(0.5),
        twoSided: Uint8Array.of(0, 0, 1, 1),
    };
    const proxy = buildTriangleProxy(snapshot);
    const probes = [[-3, 1, 0], [3, 1, 0], [0, 1, 6]];
    const samples = sampleProbeCorrectionReceivers(snapshot, proxy, probes, 32);
    assert.ok(samples.some(({ normal }) => normal[1] > 0.99), 'The useful floor remains in the sample set.');
    assert.ok(samples.some(({ normal }) => normal[0] > 0.99) && samples.some(({ normal }) => normal[0] < -0.99),
        'Both sides of the narrow wall are sampled despite the much larger floor area.');
    assert.throws(() => sampleProbeCorrectionReceivers(snapshot, proxy, probes, 257), /bounded receiver budget/);
});
