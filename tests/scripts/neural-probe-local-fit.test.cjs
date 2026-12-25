const assert = require('node:assert/strict');
const test = require('node:test');

const source = '../../cocos/gi/light-probe/neural/';

async function fixture (powers) {
    const { fitLocalReadout } = await import(source + 'fit-local-transport.mjs');
    const { localStride, predictLocalTransport } = await import(source + 'local-transport-worker.mjs');
    const prior = new Float32Array(localStride * powers.length);
    for (const [i, power] of powers.entries()) {
        const offset = i * localStride;
        prior.set([0, 0, 0, 0, 0, 1, 0, power, power, power, 0, 1, 0, 0, 1, 1], offset);
        prior.fill(0xffffff, offset + 16, offset + localStride);
    }
    return (scales, rows, calibration, baselineCount) => {
        const weights = prior.slice();
        const poses = scales.map((_, i) => [0, 1 + i * 0.01, 0]);
        const targets = new Float32Array(poses.length * 27);
        for (const [i, pose] of poses.entries()) {
            const signal = predictLocalTransport({ weights, probeCount: 1 }, pose);
            targets.set(signal.map(x => x * scales[i]), i * 27);
        }
        const stats = fitLocalReadout(weights, poses, targets, rows, 1, 6, () => {}, calibration, baselineCount);
        return { stats, gains: powers.map((_, i) => weights[i * localStride + 15]) };
    };
}

test('a calibrated probe can keep the unadjusted path estimate', async () => {
    const fit = await fixture([1]);
    // Row 1 is the calibration row, even though its sample ID precedes row 2.
    const result = fit([1.5, 1, 1.5], [0, 2, 1], 1, 2);
    assert.ok(result.stats.fitEpochs > 0);
    assert.equal(result.stats.bestEpoch, 0);
    assert.deepEqual(result.gains, [1]);
    assert.ok(fit([1.5, 1.5, 1.5], [0, 2, 1], 1, 2).gains[0] > 1);
});

test('overlapping refinement samples do not push weak kernels to explain a brighter neighbour', async () => {
    const scales = [1.01, 1.01, 1.01, 1.01];
    const rows = [0, 1, 2, 3];
    const single = await fixture([1]);
    assert.deepEqual(single(scales, rows, 0, 1), single(scales, rows, 0));
    const pair = await fixture([0.05, 1]);
    const plain = pair(scales, rows, 0);
    const refined = pair(scales, rows, 0, 1);
    assert.ok(refined.gains[0] > 1 && refined.gains[0] < plain.gains[0]);
    assert.ok(refined.gains[1] > 1);
    assert.deepEqual(plain, pair(scales, rows, 0, rows.length));
});

// An analytic blocker perpendicular to +X crosses the kernel's hemisphere
// around +Z. Fill the actual 6-bit depth map directly from ray/plane hits.
function wallKernel (distance) {
    const weights = new Float32Array(32);
    weights.set([0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 1, 0, 0.03, 0.002, 1]);
    for (let j = 0; j < 64; ++j) {
        const u = ((j & 7) - 3.5) / 4;
        const v = ((j >> 3) - 3.5) / 4;
        const x = (u + v) / 2;
        const y = (u - v) / 2;
        const z = 1 - Math.abs(x) - Math.abs(y);
        const hit = x > 0 ? distance * Math.hypot(x, y, z) / x : Infinity;
        const code = Math.min(63, Math.round(Math.sqrt(hit / weights[14])));
        weights[16 + (j >> 2)] += code << (6 * (j & 3));
    }
    return { probeCount: 1, weights };
}

test('plane-aware models restore visible light and remove leakage without changing old assets', async () => {
    const { predictLocalTransport } = await import(source + 'local-transport-worker.mjs');
    const wall = wallKernel(0.75);
    const legacy = { ...wall, training: { spotQuadrature: 1 } };
    const current = { ...wall, training: { spotQuadrature: 1, planeVisibility: 1 } };
    const clear = { ...wallKernel(Infinity), training: current.training };
    for (const spot of [false, true]) {
        const pose = x => spot ? [x, 0, 1.9, 0, 0, -1, 0.5, 0.2] : [x, 0, 1.9];
        const support = (model, x) => predictLocalTransport(model, pose(x))[0] / predictLocalTransport(clear, pose(x))[0];
        assert.ok(support(legacy, 0.6) < 0.7);
        assert.ok(support(current, 0.6) > 0.95);
        assert.ok(support(legacy, 0.85) > 0.2);
        assert.ok(support(current, 0.85) < 0.03);
        let last = support(current, 0.1);
        for (let n = 101; n <= 1200; ++n) {
            const value = support(current, n / 1000);
            assert.ok(value >= 0 && value <= 1);
            assert.ok(Math.abs(value - last) < 0.02);
            last = value;
        }
    }
    assert.deepEqual(predictLocalTransport(wall, [0.6, 0, 1.9]), predictLocalTransport(legacy, [0.6, 0, 1.9]));
});

test('sparse and degenerate depth maps fall back to the original finite visibility', async () => {
    const { predictLocalTransport } = await import(source + 'local-transport-worker.mjs');
    const model = wallKernel(Infinity);
    for (const code of [0, 1, 20, 62]) {
        // Only one central tap contains a finite hit.
        model.weights[23] = 0xffffc0 | code;
        const refined = { ...model, training: { planeVisibility: 1 } };
        const input = [0, 0, 1.9];
        const predicted = predictLocalTransport(refined, input);
        assert.ok(predicted.every(Number.isFinite));
        assert.deepEqual(predicted, predictLocalTransport(model, input));
    }
});
