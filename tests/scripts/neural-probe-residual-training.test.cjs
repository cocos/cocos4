const assert = require('node:assert/strict');
const test = require('node:test');

const source = '../../cocos/gi/light-probe/neural/';

test('local training mines only training residuals and preserves the reserved split and budget', async () => {
    const { sampleLocalTransport } = await import(source + 'local-refinement.mjs');
    const count = 128;
    const poses = Array.from({ length: count + 5 }, (_, i) => [i / 10, 1, 0]);
    const proxy = {
        lightDomain: { min: [-1, 0, -1], max: [14, 2, 1] },
        nearSurface: () => false, occluded: () => false, firstSurfaceHit: () => null, surfaceDistance: () => 1,
    };
    const weights = new Float32Array(32);
    weights.set([0, 0, 0, 0, 0, 1, 0]);
    weights.fill(0xffffff, 16);
    const mine = (row) => {
        let t = 0;
        const random = () => (++t % 23) / 23;
        return sampleLocalTransport(proxy, weights, 1, poses.slice(), count, 16, random, (batch, start) => {
            const targets = new Float32Array(batch.length * 27);
            for (let i = 0; i < batch.length; ++i) {
                if (start + i === row) targets[i * 27] = 1;
            }
            return targets;
        });
    };
    for (const row of [33, 130, -1]) {
        const sample = mine(row);
        assert.equal(sample.sampling.refinedSamples, 0);
        assert.deepEqual(sample.samples, poses);
    }
    const hot = mine(64);
    assert.equal(hot.trainingCount, count);
    assert.equal(hot.sampling.highErrorPoses, 1);
    assert.equal(hot.sampling.refinedSamples, 3);
    assert.equal(hot.targets.length, poses.length * 27);
    assert.deepEqual(hot.samples.slice(count), poses.slice(count));
    assert.deepEqual(hot.samples.slice(0, count - 16), poses.slice(0, count - 16));
    assert.deepEqual(hot.samples.slice(count - 16, count - 3), poses.slice(count - 13, count));
    for (const pose of hot.samples.slice(count - 3, count)) {
        assert.ok(Math.hypot(pose[0] - 6.4, pose[1] - 1, pose[2]) < 0.65);
    }
    proxy.occluded = () => true;
    assert.equal(mine(64).sampling.refinedSamples, 0);
});

test('near-field cone integration respects masks, cutoff, continuity and old model metadata', async () => {
    const { predictLocalTransport, localResponse } = await import(source + 'local-transport-worker.mjs');
    const weights = new Float32Array(32);
    weights.set([0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1, 0, 0.04, 0.01, 1]);
    weights.fill(0xffffff, 16);
    const legacy = { probeCount: 1, weights };
    const current = { ...legacy, training: { spotQuadrature: 1 } };
    const input = [0.27, 0.12, 0, 0, -1, 0, 0.94, 0.25];
    assert.equal(localResponse(weights, 0, input, 0), 0);
    assert.equal(predictLocalTransport(legacy, input)[0], 0);
    assert.ok(predictLocalTransport(current, input)[0] > 0);
    assert.equal(predictLocalTransport(current, input, 0.1)[0], 0);
    assert.equal(predictLocalTransport(current, [0, -0.1, 0, 0, 1, 0, 0.9, 0.25])[0], 0);
    const omni = input.slice(0, 3);
    assert.deepEqual(predictLocalTransport(legacy, omni), predictLocalTransport(current, omni));
    const at = delta => predictLocalTransport(current, [0, Math.sqrt(0.32) + delta, 0, 0, -1, 0, 0.94, 0.25])[0];
    assert.ok(Math.abs(at(1e-6) - at(-1e-6)) < 1e-5);
    weights.fill(0, 16);
    assert.equal(predictLocalTransport(current, input)[0], 0);
});
