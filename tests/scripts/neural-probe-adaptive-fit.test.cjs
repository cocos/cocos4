const assert = require('node:assert/strict');
const test = require('node:test');

const source = '../../cocos/gi/light-probe/neural/';

function corner (albedo = 0.6) {
    return {
        positions: new Float32Array([
            -3, 0, -3, -3, 0, 3, 3, 0, 3,
            -3, 0, -3, 3, 0, 3, 3, 0, -3,
            -3, 0, -3, 3, 0, -3, 3, 3, -3,
            -3, 0, -3, 3, 3, -3, -3, 3, -3,
        ]),
        albedos: new Float32Array(12).fill(albedo),
        twoSided: new Uint8Array(4).fill(1),
        lightDomain: { min: [-2, 0.7, -2], max: [2, 2.4, 2] },
    };
}

const probes = [[0, 1, 0], [1, 2, -1], [1, 1, 1]];
const placement = { min: [-3, 0, -3], max: [3, 3, 3], count: probes.length };
const options = { trainingCount: 128, heldoutCount: 8, epochs: 96, probePositions: probes };

test('adaptive fits select on separate poses, never on final holdout labels', async () => {
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    for (const lightKind of ['spot', 'omni', 'directional']) {
        const config = { ...options, lightKind, localTransport: lightKind !== 'directional' };
        let cache;
        const trained = trainProbeVolume(corner(), placement, config, undefined, c => { cache = c; });
        const { training } = trained;
        assert.equal(training.epochs, options.epochs);
        assert.equal(training.samples, options.trainingCount);
        assert.ok(training.calibrationPoses > 0 && training.calibrationPoses < training.samples);
        assert.ok(training.bestEpoch > 0 && training.bestEpoch <= training.fitEpochs);
        assert.ok(training.fitEpochs <= (config.localTransport ? 12 : options.epochs));
        // Perturbing only the truly held-out answers must change reported error
        // without changing any fitted coefficient, stopping point or pose.
        cache.heldoutTargets.fill(100);
        const replay = trainProbeVolume(corner(), placement, { ...config, sampleCache: cache });
        assert.equal(replay.training.reusedSamples, options.trainingCount);
        assert.equal(replay.training.bestEpoch, training.bestEpoch);
        assert.equal(replay.training.fitEpochs, training.fitEpochs);
        assert.deepEqual(replay.weights, trained.weights);
        assert.notEqual(replay.metrics.heldoutDiffuseRmse, trained.metrics.heldoutDiffuseRmse);
    }
});

test('held-out diagnostics distinguish missed highlights from excess energy without changing the model', async () => {
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const config = { ...options, localTransport: true, lightKind: 'spot' };
    let sampleCache;
    const baseline = trainProbeVolume(corner(), placement, config, undefined, c => { sampleCache = c; });
    const replay = () => trainProbeVolume(corner(), placement, { ...config, sampleCache });
    sampleCache.heldoutTargets.fill(0);
    const excess = replay();
    assert.equal(excess.metrics.heldoutExcessDiffuseErrorShare, 1);
    assert.equal(excess.metrics.heldoutDiffuseRelativeL2, null);
    const pose = 3;
    sampleCache.heldoutTargets[27 * probes.length * pose] = 100;
    const missed = replay();
    assert.deepEqual(missed.metrics.heldoutWorstDiffusePose, sampleCache.heldoutPoses[pose]);
    assert.ok(missed.metrics.heldoutExcessDiffuseErrorShare < 0.001);
    assert.ok(missed.metrics.heldoutWorstDiffuseErrorShare > 0.999);
    assert.deepEqual(missed.weights, baseline.weights);
});

test('plane-aware training reuses only samples mined with the same visibility rule', async () => {
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const { predictLocalTransport } = await import(source + 'local-transport-worker.mjs');
    for (const lightKind of ['spot', 'omni']) {
        const config = { ...options, localTransport: true, lightKind };
        let cache;
        const trained = trainProbeVolume(corner(), placement, config, undefined, c => { cache = c; });
        assert.equal(trained.training.planeVisibility, 1);
        assert.equal(cache.recipe.localSamplingRevision, 2);
        for (const { position, expected } of trained.validation) {
            assert.deepEqual(predictLocalTransport(trained, position), expected);
        }
        cache.recipe.localSamplingRevision = 1;
        const retrained = trainProbeVolume(corner(), placement, { ...config, sampleCache: cache });
        assert.equal(retrained.training.reusedSamples, 0);
        assert.deepEqual(retrained.weights, trained.weights);
    }
});

test('local sweeps converge within their budget and leave fully absorbing scenes dark', async () => {
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const config = { ...options, localTransport: true };
    const lit = trainProbeVolume(corner(), placement, config);
    const dark = trainProbeVolume(corner(0), placement, config);
    assert.ok(lit.training.fitEpochs > 0 && lit.training.fitEpochs < 12);
    assert.equal(dark.training.fitEpochs, 0);
    assert.equal(dark.training.bestEpoch, 0);
    assert.equal(dark.metrics.heldoutDiffuseRmse, 0);
    assert.equal(dark.metrics.heldoutWorstDiffusePose, null);
    assert.equal(dark.metrics.heldoutWorstDiffuseErrorShare, 0);
    const one = trainProbeVolume(corner(), placement, { ...config, epochs: 1 });
    assert.equal(one.training.fitEpochs, 1);
    assert.equal(one.training.bestEpoch, 1);
});

test('spatial clustering preserves energy and the first moment across bounce depths', async () => {
    const { learnLocalKernels } = await import(source + 'fit-local-transport.mjs');
    const { trainingProbePaths } = await import(source + '../../transport/geometry-guide.mjs');
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
    const { localStride } = await import(source + 'local-transport-worker.mjs');
    const proxy = buildTriangleProxy(corner());
    const settings = { trainingCount: 128, maximumBounces: 3 };
    const kernels = learnLocalKernels(proxy, probes, settings, () => {});
    let probe = 0;
    for (const { paths, stride, directions } of trainingProbePaths(proxy, probes, settings.maximumBounces)) {
        const expected = new Float64Array(6);
        const actual = new Float64Array(6);
        let secondary = 0;
        const add = (output, rgb, direction) => {
            const energy = rgb[0] + rgb[1] + rgb[2];
            for (let k = 0; k < 3; ++k) {
                output[k] += rgb[k];
                output[3 + k] += energy * direction[k];
            }
        };
        for (let i = 0; i < paths.length; i += stride) {
            if (paths[i + 10] > 0) ++secondary;
            add(expected, paths.subarray(i + 6, i + 9), directions[paths[i + 9] / 9]);
        }
        assert.ok(secondary > 0);
        for (let i = 0; i < kernels.length; i += localStride) {
            if (kernels[i] === probe) add(actual, kernels.subarray(i + 7, i + 10), kernels.subarray(i + 10, i + 13));
        }
        for (let k = 0; k < expected.length; ++k) {
            assert.ok(Math.abs(actual[k] - expected[k] * 4 * Math.PI / directions.length) < 1e-6);
        }
        ++probe;
    }
    assert.equal(probe, probes.length);
});

test('a sparse spotlight sample has less leverage than an on-axis omni sample', async () => {
    const { fitLocalReadout } = await import(source + 'fit-local-transport.mjs');
    const { localStride, predictLocalTransport } = await import(source + 'local-transport-worker.mjs');
    function fit (pose) {
        const weights = new Float32Array(localStride);
        weights.set([0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 0, 0, 0, 1, 1]);
        weights.fill(0xffffff, 16);
        const target = predictLocalTransport({ weights, probeCount: 1 }, pose).map(value => value * 2);
        fitLocalReadout(weights, [pose], target, [0], 1, 4, () => {}, 0);
        return weights[15];
    }
    const omni = fit([0, 1, 0]);
    const spot = fit([0, 1, 0, 0, -1, 0, 0.9, 0.4]);
    assert.ok(1 < spot && spot < omni);
});

test('local training restores the best checkpoint even when the last sweep changes gains', async () => {
    const { fitLocalReadout } = await import(source + 'fit-local-transport.mjs');
    const { localResponse, localStride, predictLocalTransport } = await import(source + 'local-transport-worker.mjs');
    const initial = new Float32Array(localStride * 2);
    // Two co-located kernels are correlated. Coordinate descent continues
    // redistributing energy between them after the calibration optimum.
    for (const offset of [0, localStride]) {
        initial.set([0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 0, 0, 0, 1, 1], offset);
        initial.fill(0xffffff, offset + 16, offset + localStride);
    }
    const poses = Array.from({ length: 160 }, (_, n) => [0, 1 + n / 500, 0]);
    const rows = poses.map((_, n) => n);
    const targets = new Float32Array(27 * rows.length);
    for (const row of rows) {
        const value = localResponse(initial, 0, poses[row], 0);
        targets.fill(2 * 1.15 * 0.282095 * value, row * 27, row * 27 + 3);
    }
    const run = (epochs, calibrationPoses) => {
        const weights = initial.slice();
        const stats = fitLocalReadout(weights, poses, targets, rows, 1, epochs, () => {}, calibrationPoses);
        return { weights, stats };
    };
    const first = run(1, 16);
    for (const row of rows.slice(-16)) {
        const expected = predictLocalTransport({ weights: first.weights, probeCount: 1 }, poses[row]);
        targets.set(expected, row * 27);
    }
    const best = run(12, 16);
    assert.equal(best.stats.bestEpoch, 1);
    assert.ok(best.stats.fitEpochs > best.stats.bestEpoch && best.stats.fitEpochs < 12);
    assert.deepEqual(best.weights, first.weights);
    assert.notDeepEqual(run(12, 0).weights, first.weights);
});
