const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = '../../cocos/gi/light-probe/neural/';

function roomWithDoor() {
    const positions = [];
    function quad(a, b, c, d) {
        positions.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
    quad([-3, 0, -3], [-3, 0, 3], [3, 0, 3], [3, 0, -3]);
    quad([-3, 0, 0], [-0.75, 0, 0], [-0.75, 3, 0], [-3, 3, 0]);
    quad([0.75, 0, 0], [3, 0, 0], [3, 3, 0], [0.75, 3, 0]);
    const triangles = positions.length / 9;
    return {
        positions: Float32Array.from(positions),
        albedos: new Float32Array(triangles * 3).fill(0.55),
        twoSided: new Uint8Array(triangles).fill(1),
        lightDomain: { min: [-2, 0.6, -2], max: [2, 2.4, 2] },
    };
}

test('triangle proxy preserves an opening and blocks both sides of the wall', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const scene = buildTriangleProxy(roomWithDoor());
    assert.equal(scene.occluded([0, 1, -2], [0, 1, 2]), false);
    assert.equal(scene.occluded([2, 1, -2], [2, 1, 2]), true);
    assert.equal(scene.occluded([2, 1, 2], [2, 1, -2]), true);
    assert.equal(scene.occludedDirection([0, 1, -2], [0, 0, 1]), false);
    assert.equal(scene.occludedDirection([2, 1, -2], [0, 0, 1]), true);
    assert.equal(scene.nearSurface([0, 0.01, 1], 0.1), true);
    assert.equal(scene.nearSurface([0, 1, 1], 0.1), false);
});

test('geometry guide keeps spot bounce through a doorway and darkens a sealed room', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { createProbeGeometryGuide, createReceiverGeometryScene, constrainProbePrediction } = await import(source + 'geometry-guide.mjs');
    function rooms(closed) {
        const fixture = roomWithDoor();
        const positions = Array.from(fixture.positions);
        const quad = (a, b, c, d) => positions.push(...a, ...b, ...c, ...a, ...c, ...d);
        quad([-3, 3, -3], [-3, 3, 3], [3, 3, 3], [3, 3, -3]);
        quad([-3, 0, -3], [-3, 3, -3], [-3, 3, 3], [-3, 0, 3]);
        quad([3, 0, -3], [3, 3, -3], [3, 3, 3], [3, 0, 3]);
        quad([-3, 0, -3], [-3, 3, -3], [3, 3, -3], [3, 0, -3]);
        quad([-3, 0, 3], [-3, 3, 3], [3, 3, 3], [3, 0, 3]);
        if (closed) quad([-0.75, 0, 0], [-0.75, 3, 0], [0.75, 3, 0], [0.75, 0, 0]);
        const triangles = positions.length / 9;
        return {
            lightDomain: fixture.lightDomain,
            positions: Float32Array.from(positions),
            albedos: new Float32Array(triangles * 3).fill(0.55),
            twoSided: new Uint8Array(triangles).fill(1),
        };
    }

    const probes = [[2, 0.3, 1], [0, 0.3, 1], [0, 0.3, -1]];
    const lamp = [0, 1.3, -1, 0, -0.196116, 0.980581, 0.85, 0.35];
    const open = rooms(false);
    assert.equal(buildTriangleProxy(open).occluded(probes[0], lamp.slice(0, 3)), true);
    const closedGuide = createProbeGeometryGuide(rooms(true), probes);
    const closedResult = closedGuide.evaluate(lamp, 'spot', 15);
    assert.ok(closedResult.slice(0, 54).every(value => value === 0));
    assert.ok(closedResult[54] > 0);
    const openGuide = createProbeGeometryGuide(open, probes);
    assert.ok(openGuide.evaluate(lamp, 'spot', 15)[0] > 0);
    assert.ok(openGuide.evaluate(lamp, 'spot', 0.1).every(value => value === 0));
    const unconstrained = new Float32Array(closedResult.length).fill(3);
    assert.ok(constrainProbePrediction(unconstrained, closedResult).slice(0, 54).every(value => value === 0));

    const planarSites = [[2, 0.035, 1, 0, 1, 0], [0, 0.035, 1, 0, 1, 0], [0, 0.035, -1, 0, 1, 0]];
    const closedPlanar = createReceiverGeometryScene(rooms(true)).planarGuide;
    closedPlanar.prepare(planarSites);
    const closedDiffuse = closedPlanar.evaluate(lamp, 'spot', 15);
    assert.ok(closedDiffuse.slice(0, 6).every(value => value === 0));
    assert.ok(closedDiffuse[6] > 0);
    const openPlanar = createReceiverGeometryScene(open).planarGuide;
    openPlanar.prepare(planarSites);
    assert.ok(openPlanar.evaluate(lamp, 'spot', 15)[0] > 0);
});

test('sampled first surface retains sidedness and directional light orientation', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { createProbeGeometryGuide } = await import(source + 'geometry-guide.mjs');
    const fixture = roomWithDoor();
    const floor = {
        lightDomain: fixture.lightDomain,
        positions: fixture.positions.slice(0, 18),
        albedos: new Float32Array(6).fill(0.55),
        twoSided: new Uint8Array(2),
    };
    const above = [0, 1, 0];
    const below = [0, -1, 0];
    const proxy = buildTriangleProxy(floor);
    assert.equal(proxy.firstSurfaceHit(below, [0, 1, 0]).albedo, null);
    assert.equal(proxy.occluded(below, above), true);
    const guide = createProbeGeometryGuide(floor, [above]);
    assert.ok(guide.evaluate([0, -1, 0], 'directional')[0] > 0);
    assert.ok(guide.evaluate([0, 1, 0], 'directional').every(value => value === 0));
});

test('geometry guide finds a narrow spotlight footprint between probe ray directions', async () => {
    const { createProbeGeometryGuide } = await import(source + 'geometry-guide.mjs');
    const fixture = roomWithDoor();
    const floor = {
        lightDomain: fixture.lightDomain,
        positions: fixture.positions.slice(0, 18),
        albedos: new Float32Array(6).fill(0.55),
        twoSided: new Uint8Array(2),
    };
    const probes = [[0.53, 0.25, -0.41], [0.53, -0.25, -0.41]];
    const guide = createProbeGeometryGuide(floor, probes, { raysPerProbe: 12, maximumBounces: 1 });
    const lamp = [0.1, 1.3, -0.13, 0, -1, 0, Math.cos(2 * Math.PI / 180), 0.35];
    const radiance = guide.evaluate(lamp, 'spot', 3);
    assert.ok(radiance[0] > 1e-5);
    assert.ok(radiance.slice(27).every(value => value === 0));
    assert.ok(guide.evaluate(lamp, 'spot', 1).every(value => value === 0));
});

test('guide bounds predictions by geometry while preserving signed SH coefficients', async () => {
    const { constrainProbePrediction } = await import(source + 'geometry-guide.mjs');
    const baseline = new Float32Array(27);
    baseline[0] = 1;
    baseline[3] = -0.1;
    const prediction = new Float32Array(baseline);
    prediction[0] = 10;
    const constrained = constrainProbePrediction(prediction, baseline);
    assert.ok(constrained[0] > 1 && constrained[0] <= 1.25);
    assert.ok(constrained[3] < 0);
    prediction[0] = NaN;
    assert.deepEqual(constrainProbePrediction(prediction, baseline), baseline);
});

test('same snapshot and probe settings produce finite deterministic trained SH', async () => {
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const placement = { min: [-2.5, 0.15, -2.5], max: [2.5, 2.8, 2.5], count: 8 };
    const options = { trainingCount: 24, heldoutCount: 4, epochs: 8, seed: 4211 };
    const progress = new Set();
    const trained = trainProbeVolume(roomWithDoor(), placement, options, phase => progress.add(phase));
    const repeated = trainProbeVolume(roomWithDoor(), placement, options);
    assert.equal(trained.placement.positions.length, 8);
    assert.deepEqual(trained.layers, [3, 18, 18, 216]);
    assert.ok(trained.weights.every(Number.isFinite));
    assert.deepEqual(trained.weights, repeated.weights);
    assert.deepEqual(trained.placement.positions, repeated.placement.positions);
    assert.deepEqual(progress, new Set(['proxy', 'placement', 'transport', 'samples', 'training', 'verify']));
});

test('elongated probe placement adds clear paired wall anchors and preserves the probe budget', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { learnProbePlacement } = await import(source + 'placement.mjs');
    const { samplePilotField } = await import(source + 'train.mjs');
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const positions = [];
    function quad(a, b, c, d) {
        positions.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
    quad([-13, 0, -1.2], [-13, 0, 1.2], [13, 0, 1.2], [13, 0, -1.2]);
    quad([-13, 0, -1.2], [-13, 3, -1.2], [13, 3, -1.2], [13, 0, -1.2]);
    quad([-13, 0, 1.2], [-13, 3, 1.2], [13, 3, 1.2], [13, 0, 1.2]);
    const placement = { min: [-12, 0.15, -1.3], max: [12, 3, 1.3], count: 24 };
    const snapshot = (triangles) => ({
        positions: Float32Array.from(positions.slice(0, triangles * 9)),
        albedos: new Float32Array(triangles * 3).fill(0.55),
        twoSided: new Uint8Array(triangles).fill(1),
        lightDomain: { min: placement.min, max: placement.max },
    });
    const options = { trainingCount: 24, heldoutCount: 4, epochs: 8, seed: 4211 };
    const corridor = snapshot(6);
    const proxy = buildTriangleProxy(corridor);
    const model = trainProbeVolume(corridor, placement, options);
    const probes = model.placement.positions;
    const wallAnchors = (points) => points.filter(([, y, z]) => Math.abs(y - 1.575) < 1e-9 && Math.abs(z) > 1);
    const paired = wallAnchors(probes);
    assert.equal(probes.length, placement.count);
    assert.equal(new Set(probes.map(point => point.join(','))).size, placement.count);
    assert.equal(paired.length, 6);
    assert.ok(paired.every(point => !proxy.nearSurface(point, 0.03) && Math.abs(point[2]) < 1.2));
    assert.deepEqual(trainProbeVolume(corridor, placement, { ...options, lightKind: 'spot' }).placement.positions, probes);

    const openSide = buildTriangleProxy(snapshot(4));
    const fallback = learnProbePlacement(openSide, placement, samplePilotField);
    assert.equal(fallback.positions.length, placement.count);
    assert.equal(wallAnchors(fallback.positions).length, 0, 'a one-sided wall should keep the existing placement');
});

test('probe placement reserves clear floor receivers in a wide scene with a lower foundation', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { learnProbePlacement } = await import(source + 'placement.mjs');
    const { samplePilotField } = await import(source + 'train.mjs');
    const positions = [];
    function floor(x0, x1, z0, z1, y) {
        const a = [x0, y, z0];
        const b = [x0, y, z1];
        const c = [x1, y, z1];
        const d = [x1, y, z0];
        positions.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
    floor(-13, 13, -12, 12, 0);
    floor(-13, 13, -12, 12, -0.4);
    floor(2, 8, 2, 8, 1.3);
    const min = [-12, -0.05, -11];
    const max = [12, 4, 11];
    const count = 32;
    const proxy = buildTriangleProxy({
        positions: Float32Array.from(positions),
        albedos: new Float32Array(positions.length / 3).fill(0.55),
        lightDomain: { min, max },
    });
    const placement = { min, max, count };
    const result = learnProbePlacement(proxy, placement, samplePilotField);
    const nonCorner = result.positions.slice(8);
    const lowProbes = nonCorner.filter(([, y]) => y > 0 && y < 0.06);
    const quadrants = new Set(lowProbes.map(([x, , z]) => `${Math.sign(x)},${Math.sign(z)}`));

    assert.equal(result.positions.length, count);
    assert.equal(new Set(result.positions.map(point => point.join(','))).size, count);
    assert.deepEqual(result, learnProbePlacement(proxy, placement, samplePilotField));
    assert.ok(lowProbes.length >= 8);
    assert.equal(quadrants.size, 4);
    assert.ok(lowProbes.every(point => !proxy.nearSurface(point, 0.005)));
    assert.ok(nonCorner.every(([, y]) => y > 0));
    assert.ok(nonCorner.some(([, y]) => y > 1.3));
});

test('omni readout preserves a dimming trend away from a probe with brighter training examples', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { buildProbeTransport, computeDiffuseTargets, trainSceneModel } = await import(source + 'train.mjs');
    const { predictLight, probeStride } = await import(source + 'model-format.mjs');
    const positions = [];
    function quad(a, b, c, d) {
        positions.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
    quad([-10, 0, -3], [-10, 0, 3], [10, 0, 3], [10, 0, -3]);
    quad([-10, 0, -3], [-10, 3, -3], [10, 3, -3], [10, 0, -3]);
    quad([-10, 0, 3], [-10, 3, 3], [10, 3, 3], [10, 0, 3]);
    const corridor = buildTriangleProxy({
        positions: Float32Array.from(positions),
        albedos: new Float32Array(18).fill(0.55),
        twoSided: new Uint8Array(6).fill(1),
        lightDomain: { min: [-10, 0.25, -2.95], max: [10, 2.8, 2.95] },
    });
    const probes = [[-6, 0.75, 0.1], [-1, 0.2, -2.4], [2, 0.4, 2.4], [6, 0.2, -2.5]];
    const model = trainSceneModel(corridor, { probes, trainingCount: 320, heldoutCount: 8, epochs: 80, seed: 4211 });
    const trajectory = [[6, 0.8, 0.3], [7, 0.8, 0.3], [8, 0.8, 0.3]];
    const teacher = computeDiffuseTargets(trajectory, corridor, buildProbeTransport(probes, corridor, true), 9, () => {}, 'omni');
    // SH0 for probe 2 tracks average radiance. The unweighted readout reversed its falloff on these held-out poses.
    const coefficient = 2 * probeStride;
    const reference = trajectory.map((_, sample) => teacher[sample * probes.length * probeStride + coefficient]);
    const predicted = trajectory.map(pose => predictLight(model, pose)[coefficient]);
    assert.ok(reference[0] > reference[1] && reference[1] > reference[2], 'teacher radiance should decrease');
    assert.ok(predicted[0] > predicted[1] && predicted[1] > predicted[2], `predicted radiance should decrease: ${predicted}`);
});

test('adaptive omni sampling saves poses in a smooth nonzero field and reserves the same held-out poses', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { trainSceneModel } = await import(source + 'train.mjs');
    const room = roomWithDoor();
    const proxy = buildTriangleProxy({
        ...room,
        positions: room.positions.slice(0, 18),
        albedos: room.albedos.slice(0, 6),
        twoSided: room.twoSided.slice(0, 2),
        lightDomain: { min: [-0.25, 2.1, -0.25], max: [0.25, 2.4, 0.25] },
    });
    const options = {
        probes: [[0.3, 1, 0.4], [1, 1.3, -1], [-1, 1, 1]],
        trainingCount: 96, heldoutCount: 12, epochs: 120, seed: 4211,
    };
    const fixed = trainSceneModel(proxy, options);
    const adaptive = trainSceneModel(proxy, { ...options, adaptiveSampling: true });
    const repeated = trainSceneModel(proxy, { ...options, adaptiveSampling: true });
    assert.equal(adaptive.training.adaptiveSampling, true);
    assert.equal(adaptive.training.sampleBudget, options.trainingCount);
    assert.ok(adaptive.training.samples < options.trainingCount);
    assert.ok(adaptive.training.calibrationSamples > 0);
    assert.ok(adaptive.metrics.heldoutDiffuseRelativeL2 > 0 && adaptive.metrics.heldoutDiffuseRelativeL2 < 0.04);
    assert.deepEqual(adaptive.validation.map(({ position }) => position), fixed.validation.map(({ position }) => position));
    assert.deepEqual(adaptive.weights, repeated.weights);
});

test('adaptive omni sampling preserves the exact fixed model when a changing field needs the full budget', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { trainSceneModel } = await import(source + 'train.mjs');
    const proxy = buildTriangleProxy(roomWithDoor());
    const options = {
        probes: [[0.3, 1, 0.4], [1, 1.3, -1], [-1, 1, 1]],
        trainingCount: 96, heldoutCount: 12, epochs: 32, seed: 4211,
    };
    const fixed = trainSceneModel(proxy, { ...options, adaptiveSampling: false });
    const adaptive = trainSceneModel(proxy, { ...options, adaptiveSampling: true });
    assert.equal(adaptive.training.samples, options.trainingCount);
    assert.ok(adaptive.training.refinedSamples > 0);
    assert.deepEqual(adaptive.weights, fixed.weights);
    assert.deepEqual(adaptive.metrics, fixed.metrics);
    assert.deepEqual(adaptive.validation, fixed.validation);
});

test('spot cone and directional light change the physical teacher at a fixed probe', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { buildProbeTransport, computeDiffuseTargets } = await import(source + 'train.mjs');
    const room = roomWithDoor();
    const floor = buildTriangleProxy({
        ...room,
        positions: room.positions.slice(0, 18),
        albedos: room.albedos.slice(0, 6),
        twoSided: new Uint8Array(2),
    });
    const transport = buildProbeTransport([[0, 1.3, 0]], floor, true);
    const spot = computeDiffuseTargets([
        [0, 2, 0, 0, -1, 0, Math.cos(Math.PI / 6), 0],
        [0, 2, 0, 0, 1, 0, Math.cos(Math.PI / 6), 0],
        [0, 2, 0, Math.sin(Math.PI / 4), -Math.cos(Math.PI / 4), 0, Math.cos(Math.PI / 6), 0],
        [0, 2, 0, Math.sin(Math.PI / 4), -Math.cos(Math.PI / 4), 0, 0, 0],
    ], floor, transport, 9, () => {}, 'spot');
    assert.ok(spot[0] > 0);
    assert.ok(spot.subarray(27, 54).every(value => value === 0));
    assert.ok(spot[81] > spot[54], 'a wider cone should illuminate more of the floor');

    const directional = computeDiffuseTargets([[0, -1, 0], [0, 1, 0]], floor, transport, 9, () => {}, 'directional');
    assert.ok(directional[0] > 0);
    assert.ok(directional.subarray(27).every(value => value === 0));
});

test('spotlight quadrature resolves a narrow beam missed by the placement proxy', async () => {
    const { buildTriangleProxy } = await import(source + 'geometry.mjs');
    const { buildProbeTransport, computeDiffuseTargets } = await import(source + 'train.mjs');
    const a = [-10, 0, -10];
    const b = [-10, 0, 10];
    const c = [10, 0, 10];
    const d = [10, 0, -10];
    const floor = buildTriangleProxy({
        positions: Float32Array.from([...a, ...b, ...c, ...a, ...c, ...d]),
        albedos: new Float32Array(6).fill(0.55),
        lightDomain: { min: [-10, 0, -10], max: [10, 4, 10] },
    });
    const lit = [0, 2, 0, 0, -1, 0, Math.cos(Math.PI / 60), 0.3];
    const unlit = [0, 2, 0, 0, 1, 0, Math.cos(Math.PI / 60), 0.3];
    const spot = floor.spotlightProxy();
    assert.equal(floor.patches.length, 384);
    assert.ok(spot.patches.length > floor.patches.length);
    assert.equal(spot.occluded, floor.occluded);
    const solve = (proxy) => computeDiffuseTargets(
        [lit, unlit], proxy, buildProbeTransport([[0, 1.3, 0]], proxy, true), 9, () => {}, 'spot',
    );
    assert.equal(solve(floor)[0], 0);
    const reference = solve(spot);
    assert.ok(reference[0] > 0);
    assert.ok(reference.subarray(27).every((value) => value === 0));
});

test('angular light models keep the same probe positions and export finite direction-dependent SH', async () => {
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const { modelFormat, spotModelFormat, directionalModelFormat, predictLight } = await import(source + 'model-format.mjs');
    const placement = { min: [-2.5, 0.15, -2.5], max: [2.5, 2.8, 2.5], count: 8 };
    const options = { trainingCount: 24, heldoutCount: 4, epochs: 8, seed: 4211 };
    const omni = trainProbeVolume(roomWithDoor(), placement, options);
    assert.equal(omni.format, modelFormat);
    for (const [lightKind, format, layers, front, back] of [
        ['spot', spotModelFormat, [8, 48, 48, 216], [0, 2, 0, 0, -1, 0, 0.5, 0.5], [0, 2, 0, 0, 1, 0, 0.5, 0.5]],
        ['directional', directionalModelFormat, [3, 32, 32, 216], [0, -1, 0], [0, 1, 0]],
    ]) {
        const model = trainProbeVolume(roomWithDoor(), placement, { ...options, lightKind, adaptiveSampling: true });
        assert.equal(model.training.adaptiveSampling, undefined);
        assert.equal(model.format, format);
        assert.equal(model.lightKind, lightKind);
        assert.deepEqual(model.layers, layers);
        assert.deepEqual(model.placement.positions, omni.placement.positions);
        assert.ok(model.weights.every(Number.isFinite));
        assert.ok(model.validation.every(({ position }) => position.length === layers[0]));
        assert.ok(predictLight(model, front).every(Number.isFinite));
        assert.notDeepEqual(predictLight(model, front), predictLight(model, back));
    }
});

test('incremental fitting traces new path poses and keeps separate holdout labels', async () => {
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const placement = { min: [-2.5, 0.15, -2.5], max: [2.5, 2.8, 2.5], count: 8 };
    const options = { trainingCount: 24, heldoutCount: 4, epochs: 8, seed: 4211, adaptiveSampling: true };
    let originalCache;
    const original = trainProbeVolume(roomWithDoor(), placement, options, undefined, (samples) => { originalCache = samples; });
    const focus = [[1.23, 1.27, 1.32], [-0.38, 1.97, -1.11]];
    const augmented = { ...options, sampleCache: originalCache, previousWeights: original.weights,
        probePositions: original.placement.positions, probePlacementStats: original.placement.stats,
        focusPoses: [originalCache.poses[0], originalCache.heldoutPoses[0], ...focus, focus[0], [99, 99, 99]] };
    let nextCache;
    const trained = trainProbeVolume(roomWithDoor(), placement, augmented, undefined, (samples) => { nextCache = samples; });
    assert.equal(trained.training.reusedSamples, originalCache.poses.length);
    assert.equal(trained.training.newSamples, focus.length);
    assert.equal(trained.training.focusSamples, focus.length);
    assert.equal(trained.training.previousHeldoutDiffuseRelativeL2, original.metrics.heldoutDiffuseRelativeL2);
    assert.deepEqual(trained.placement.positions, original.placement.positions);
    assert.deepEqual(nextCache.heldoutPoses, originalCache.heldoutPoses);
    assert.deepEqual(nextCache.heldoutTargets, originalCache.heldoutTargets);
    assert.deepEqual(nextCache.poses, [...originalCache.poses, ...focus]);
    assert.deepEqual(nextCache.targets.subarray(0, originalCache.targets.length), originalCache.targets);
    assert.equal(nextCache.targets.length, trained.training.samples * 8 * 27);
    assert.equal(trained.sampleCache, undefined);
    assert.equal(trained.targets, undefined);

    const repeated = trainProbeVolume(roomWithDoor(), placement, { ...augmented, sampleCache: nextCache });
    assert.equal(repeated.training.newSamples, 0);
    assert.equal(repeated.timings.transportMs, 0);
    assert.deepEqual(repeated.weights, trained.weights);

    const rejectedCache = trainProbeVolume(roomWithDoor(), placement, {
        ...options,
        sampleCache: { ...originalCache, heldoutTargets: new Float32Array(originalCache.heldoutTargets.length).fill(NaN) },
    });
    assert.equal(rejectedCache.training.reusedSamples, 0);
    assert.deepEqual(rejectedCache.weights, original.weights);
});

test('embedded browser Worker matches its source', () => {
    const cwd = path.resolve(__dirname, '../..');
    execFileSync(process.execPath, ['scripts/build-neural-probe-worker.cjs', '--check'], { cwd });
});

test('browser geometry Worker reuses the scene for a light range change', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const bundled = JSON.parse(bytes.match(/export const neuralProbeWorkerSource = (.+);/)[1]);
    class WorkerGlobalScope {}
    const self = new WorkerGlobalScope();
    let receive;
    let result;
    let transfers;
    self.addEventListener = (_, listener) => { receive = listener; };
    self.postMessage = (message, transfer) => { result = message; transfers = transfer; };
    vm.runInNewContext(bundled, { self, WorkerGlobalScope, Float32Array, Uint8Array });

    const snapshot = roomWithDoor();
    const positions = [[0, 0.4, -1]];
    const pose = { input: [0, 1, -1], kind: 'omni', range: 6 };
    receive({ data: { id: 1, type: 'geometry-guide-init', snapshot, positions, receiverDistance: 6 } });
    assert.equal(result.type, 'geometry-guide-ready');
    assert.equal(result.id, 1);
    assert.equal(result.statistics.probeCount, 1);
    const { bounds, links, triangles, surfaceBias } = result.occluders;
    assert.ok(bounds.length >= 6 && surfaceBias > 0);
    assert.equal(links.length, bounds.length / 6 * 4);
    assert.equal(triangles.length, snapshot.positions.length);
    assert.deepEqual(Array.from(transfers), [bounds.buffer, links.buffer, triangles.buffer]);
    receive({ data: { id: 2, type: 'geometry-guide-evaluate', poses: [pose] } });
    assert.equal(result.type, 'geometry-guide-result');
    assert.equal(result.id, 2);
    assert.ok(result.values[0][0] > 0);
    assert.equal(transfers[0], result.values[0].buffer);
    receive({ data: { id: 3, type: 'geometry-guide-evaluate', poses: [{ ...pose, range: 0.2 }] } });
    assert.equal(result.id, 3);
    assert.ok(result.values[0].every(value => value === 0));

    // The standalone geometry component generates its layout in the same Worker without fitting a model.
    const placement = { min: [-2.5, 0.15, -2.5], max: [2.5, 2.8, 2.5], count: 8 };
    receive({ data: { id: 4, type: 'geometry-guide-init', snapshot, positions: null, receiverDistance: 8,
        options: { placement, spotRays: 48 } } });
    assert.equal(result.type, 'geometry-guide-ready');
    assert.equal(result.id, 4);
    assert.equal(result.statistics.spotRays, 48);
    assert.equal(result.positions.length, placement.count);
    assert.ok(result.positions.every(point => point.every((x, i) => x >= placement.min[i] && x <= placement.max[i])));
    receive({ data: { id: 5, type: 'geometry-guide-evaluate', poses: [pose] } });
    assert.equal(result.type, 'geometry-guide-result');
    assert.equal(result.values[0].length, placement.count * 27);
    assert.ok(result.values[0].some(value => value !== 0));
});

test('browser Worker evaluates ordered physical receiver sites independently of model probes', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const bundled = JSON.parse(bytes.match(/export const neuralProbeWorkerSource = (.+);/)[1]);
    class WorkerGlobalScope {}
    const self = new WorkerGlobalScope();
    let receive;
    let result;
    let transfers;
    self.addEventListener = (_, listener) => { receive = listener; };
    self.postMessage = (message, transfer) => { result = message; transfers = transfer; };
    vm.runInNewContext(bundled, { self, WorkerGlobalScope, Float32Array, Uint8Array });

    const snapshot = roomWithDoor();
    snapshot.positions = snapshot.positions.slice(0, 18);
    snapshot.albedos = snapshot.albedos.slice(0, 6);
    snapshot.twoSided = new Uint8Array(2);
    const positions = [[0, 0.4, -1]];
    const receiverPositions = [[0, 0.25, 0], [0, -0.25, 0]];
    const pose = { input: [0, 1.3, 0, 0, -1, 0, 0.9, 0.35], kind: 'spot', range: 6 };

    receive({ data: { id: 101, type: 'geometry-guide-init-receiver-scene', snapshot } });
    assert.equal(result.type, 'geometry-guide-receivers-ready');
    assert.equal(result.id, 101);
    assert.equal(result.statistics.probeCount, 0);
    assert.equal(result.statistics.pathVertices, 0);
    assert.equal(transfers.length, 0);
    receive({ data: { id: 102, type: 'geometry-guide-evaluate', poses: [pose] } });
    assert.equal(result.type, 'geometry-guide-error');
    receive({ data: { id: 103, type: 'geometry-guide-prepare-receivers', positions: receiverPositions } });
    assert.equal(result.type, 'geometry-guide-receivers-ready');
    receive({ data: { id: 104, type: 'geometry-guide-evaluate-receivers', poses: [pose] } });
    assert.equal(result.type, 'geometry-guide-result');
    const isolatedValues = result.values[0];

    receive({ data: { id: 1, type: 'geometry-guide-init', snapshot, positions } });
    assert.equal(result.type, 'geometry-guide-ready');
    receive({ data: { id: 2, type: 'geometry-guide-prepare-receivers', positions: receiverPositions } });
    assert.equal(result.type, 'geometry-guide-receivers-ready');
    assert.equal(result.id, 2);
    assert.equal(result.statistics.probeCount, 2);
    assert.equal(result.statistics.raysPerProbe, 256);
    receive({ data: { id: 3, type: 'geometry-guide-evaluate-receivers', poses: [pose] } });
    assert.equal(result.type, 'geometry-guide-result');
    assert.equal(result.values[0].length, 54);
    assert.ok(result.values[0][0] > 0);
    assert.ok(result.values[0].slice(27).every(value => value === 0));
    assert.deepEqual(result.values[0], isolatedValues);
    assert.equal(transfers[0], result.values[0].buffer);

    receive({ data: { id: 4, type: 'geometry-guide-evaluate', poses: [pose] } });
    assert.equal(result.values[0].length, 27);
    receive({ data: { id: 5, type: 'geometry-guide-prepare-receivers', positions: Array(121).fill(receiverPositions[0]) } });
    assert.equal(result.type, 'geometry-guide-error');
    receive({ data: { id: 6, type: 'geometry-guide-prepare-receivers', positions: [...receiverPositions].reverse() } });
    assert.equal(result.type, 'geometry-guide-receivers-ready');
    receive({ data: { id: 7, type: 'geometry-guide-evaluate-receivers', poses: [pose] } });
    assert.ok(result.values[0].slice(0, 27).every(value => value === 0));
    assert.ok(result.values[0][27] > 0);
    receive({ data: { id: 8, type: 'geometry-guide-evaluate-receivers', poses: Array(5).fill(pose) } });
    assert.equal(result.type, 'geometry-guide-error');
    receive({ data: { id: 9, type: 'geometry-guide-prepare-receivers', positions: [] } });
    assert.equal(result.type, 'geometry-guide-receivers-ready');
    assert.equal(result.statistics.probeCount, 0);
    receive({ data: { id: 10, type: 'geometry-guide-evaluate-receivers', poses: [pose] } });
    assert.equal(result.type, 'geometry-guide-error');
});

test('browser Worker integrates planar diffuse at the specified face and reuses reordered sites', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const bundled = JSON.parse(bytes.match(/export const neuralProbeWorkerSource = (.+);/)[1]);
    class WorkerGlobalScope {}
    const self = new WorkerGlobalScope();
    let receive;
    let result;
    let transfers;
    self.addEventListener = (_, listener) => { receive = listener; };
    self.postMessage = (message, transfer) => { result = message; transfers = transfer; };
    vm.runInNewContext(bundled, { self, WorkerGlobalScope, Float32Array, Uint8Array });

    const snapshot = roomWithDoor();
    snapshot.positions = snapshot.positions.slice(0, 18);
    snapshot.albedos = snapshot.albedos.slice(0, 6);
    snapshot.twoSided = new Uint8Array(2);
    const seesFloor = [0, 0.25, 0, 0, -1, 0];
    const seesSky = [0, 0.25, 0, 0, 1, 0];
    const belowFloor = [0, -0.25, 0, 0, 1, 0];
    const leftOfCone = [0.53, 0.25, -0.41, 0, -1, 0];
    const sites = [seesFloor, seesSky, belowFloor, leftOfCone];
    const sun = { kind: 'directional', input: [0, -1, 0] };
    const narrowSpot = { kind: 'spot', input: [0.1, 1.3, -0.13, 0, -1, 0, Math.cos(2 * Math.PI / 180), 0.35], range: 3 };
    const nearPoint = { kind: 'omni', input: [0, 1, 0], range: 5 };
    const outOfRange = { ...nearPoint, range: 0.25 };

    receive({ data: { id: 1, type: 'geometry-guide-init-receiver-scene', snapshot } });
    assert.equal(result.type, 'geometry-guide-receivers-ready');
    receive({ data: { id: 2, type: 'geometry-guide-prepare-planar', sites } });
    assert.equal(result.type, 'geometry-guide-planar-ready');
    assert.equal(result.siteCount, 4);
    assert.equal(result.raysPerSite, 64);
    assert.equal(result.cachedSites, 0);
    assert.ok(result.pathVertices > 0);
    receive({ data: { id: 3, type: 'geometry-guide-evaluate-planar', poses: [sun, narrowSpot, nearPoint, outOfRange] } });
    assert.equal(result.type, 'geometry-guide-result');
    assert.equal(result.values.length, 4);
    const [sunlight, spotlight, pointLight, tooFar] = result.values;
    assert.ok(sunlight[0] > 0.5 && sunlight[0] <= 0.55 + 1e-6);
    assert.ok(sunlight.slice(3, 9).every(value => value === 0));
    assert.ok(spotlight[9] > 1e-6);
    assert.ok(pointLight[0] > 0);
    assert.ok(tooFar.every(value => value === 0));
    assert.ok(result.values.every(value => value.length === 12 && value.every(component => Number.isFinite(component) && component >= 0)));
    assert.equal(transfers[0], sunlight.buffer);

    receive({ data: { id: 4, type: 'geometry-guide-prepare-planar', sites: [belowFloor, seesFloor] } });
    assert.equal(result.siteCount, 2);
    assert.equal(result.cachedSites, 2);
    receive({ data: { id: 5, type: 'geometry-guide-evaluate-planar', poses: [sun] } });
    assert.deepEqual(result.values[0], new Float32Array([0, 0, 0, ...sunlight.slice(0, 3)]));
    receive({ data: { id: 6, type: 'geometry-guide-prepare-planar', sites: Array(769).fill(seesFloor) } });
    assert.equal(result.type, 'geometry-guide-error');
    receive({ data: { id: 7, type: 'geometry-guide-prepare-planar', sites: [[0, 1, 0, 0, 0, 0]] } });
    assert.equal(result.type, 'geometry-guide-error');
    receive({ data: { id: 8, type: 'geometry-guide-init-receiver-scene', snapshot } });
    receive({ data: { id: 9, type: 'geometry-guide-prepare-planar', sites: [seesFloor] } });
    assert.equal(result.cachedSites, 0);
    receive({ data: { id: 10, type: 'geometry-guide-prepare-planar', sites: [seesFloor, seesSky], raysPerSite: 96 } });
    assert.equal(result.raysPerSite, 96);
    assert.equal(result.cachedSites, 0);
    receive({ data: { id: 11, type: 'geometry-guide-prepare-planar', sites: [seesSky], raysPerSite: 96 } });
    assert.equal(result.raysPerSite, 96);
    assert.equal(result.cachedSites, 1);
    receive({ data: { id: 12, type: 'geometry-guide-prepare-planar', sites: [seesSky], raysPerSite: 100 } });
    assert.equal(result.type, 'geometry-guide-error');
    receive({ data: { id: 13, type: 'geometry-guide-prepare-planar', sites: [seesSky], raysPerSite: 32 } });
    assert.equal(result.raysPerSite, 32);
    assert.equal(result.cachedSites, 0);
});

test('planar diffuse refines a dominant bounce and caps the extra rays for a batch', async () => {
    const { createReceiverGeometryScene } = await import(source + 'geometry-guide.mjs');
    const height = 0.25;
    const patchCenter = height * Math.sqrt(0.5 / (32 - 0.5));
    const halfSize = 0.011;
    const a = [patchCenter - halfSize, 0, -halfSize];
    const b = [patchCenter - halfSize, 0, halfSize];
    const c = [patchCenter + halfSize, 0, halfSize];
    const d = [patchCenter + halfSize, 0, -halfSize];
    const albedo = 0.55;
    const { planarGuide: guide } = createReceiverGeometryScene({
        positions: Float32Array.from([...a, ...b, ...c, ...a, ...c, ...d]),
        albedos: new Float32Array(6).fill(albedo),
        twoSided: new Uint8Array(2),
        lightDomain: { min: [-2, 0, -2], max: [2, 2, 2] },
    });
    const lightHeight = 0.6;
    const light = [patchCenter, lightHeight, 0];
    const range = 13;
    const receiver = [0, height, 0, 0, -1, 0];
    guide.prepare([receiver], 32);
    const first = guide.evaluate(light, 'omni', range);
    assert.deepEqual(guide.statistics, { refinedSites: 1, additionalRays: 480 });

    // Independent area integration of the same small patch, using its geometry
    // term rather than the receiver's sampled directions.
    let reference = 0;
    const subdivisions = 64;
    const step = 2 * halfSize / subdivisions;
    for (let row = 0; row < subdivisions; ++row) {
        const z = a[2] + (row + 0.5) * step;
        for (let column = 0; column < subdivisions; ++column) {
            const x = a[0] + (column + 0.5) * step;
            const receiverDistanceSquared = x ** 2 + height ** 2 + z ** 2;
            const lightDistanceSquared = (x - patchCenter) ** 2 + lightHeight ** 2 + z ** 2;
            const fade = 1 - (lightDistanceSquared / range ** 2) ** 2;
            const illumination = fade ** 2 * lightHeight / (Math.sqrt(lightDistanceSquared) * (lightDistanceSquared + 0.18 ** 2));
            reference += albedo * illumination * height ** 2 * step ** 2 / (Math.PI * receiverDistanceSquared ** 2);
        }
    }
    assert.ok(first[0] > reference * 0.5 && first[0] < reference * 2, `refined irradiance ${first[0]} vs area reference ${reference}`);
    // The first coarse ray hits the patch almost perpendicularly and the other 31 miss.
    const coarseSingleHit = albedo / (lightHeight ** 2 + 0.18 ** 2) / 32;
    assert.ok(coarseSingleHit > reference * 10);
    assert.equal(guide.prepare([receiver], 32).cachedSites, 1);
    assert.deepEqual(guide.evaluate(light, 'omni', range), first);

    const sites = Array.from({ length: 28 }, (_, i) => [i * 1e-6, height, 0, 0, -1, 0]);
    guide.prepare(sites, 32);
    const crowded = guide.evaluate(light, 'omni', range);
    // Equally strong receivers share the budget instead of leaving later sites at 32 rays.
    assert.equal(guide.statistics.refinedSites, sites.length);
    assert.ok(guide.statistics.additionalRays <= 8192);
    assert.ok(crowded.every(value => value > reference * 0.4 && value < coarseSingleHit / 4));
    const moved = guide.evaluate([light[0] + 0.002, lightHeight, 0], 'omni', range);
    assert.ok(moved.every((value, i) => Math.abs(value - crowded[i]) < crowded[i] * 0.1));

    guide.prepare([...sites].reverse(), 32);
    const reverse = guide.evaluate(light, 'omni', range);
    for (let i = 0; i < sites.length; ++i) {
        assert.deepEqual(reverse.subarray(i * 3, i * 3 + 3), crowded.subarray((sites.length - i - 1) * 3, (sites.length - i) * 3));
    }
});

test('browser visibility bake keeps the doorway and measures the first opaque surface', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const bundled = JSON.parse(bytes.match(/export const neuralProbeWorkerSource = (.+);/)[1]);
    class WorkerGlobalScope {}
    const self = new WorkerGlobalScope();
    let receive;
    let result;
    self.addEventListener = (_, listener) => { receive = listener; };
    self.postMessage = (message) => { result = message; };
    vm.runInNewContext(bundled, { self, WorkerGlobalScope, Float32Array, Uint8Array, Uint16Array });
    const positions = [[0, 1, -2], [2, 1, -2], [2, 1, 2]];
    receive({ data: { type: 'bake-probe-visibility', snapshot: roomWithDoor(), positions, maxDistance: 6 } });
    assert.equal(result.type, 'visibility');
    const { resolution, depths, maxDistance, format } = result.visibility;
    assert.equal(format, 'cocos-neural-probe-visibility-v1');
    assert.equal(resolution, 32);
    assert.equal(depths.length, 3 * resolution * resolution);
    const forward = 16 * resolution + 16;
    const backward = 31 * resolution + 31;
    assert.equal(depths[forward], 65535);
    assert.ok(Math.abs(depths[resolution * resolution + forward] * maxDistance / 65535 - 2) < 0.02);
    assert.ok(Math.abs(depths[2 * resolution * resolution + backward] * maxDistance / 65535 - 2) < 0.02);
});

test('browser Worker recomputes point depth from the light pose and blocks one-sided triangles from either side', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const bundled = JSON.parse(bytes.match(/export const neuralProbeWorkerSource = (.+);/)[1]);
    class WorkerGlobalScope {}
    const self = new WorkerGlobalScope();
    let receive;
    let result;
    let transfers;
    self.addEventListener = (_, listener) => { receive = listener; };
    self.postMessage = (message, transfer) => { result = message; transfers = transfer; };
    vm.runInNewContext(bundled, { self, WorkerGlobalScope, Float32Array, Uint8Array, Uint16Array });
    const snapshot = roomWithDoor();
    snapshot.twoSided.fill(0);
    const resolution = 64;
    const range = 6;
    const request = (id, position, overrides) => receive({ data: {
        type: 'geometry-guide-point-depth', id, position, range, resolution, ...overrides,
    } });
    const forward = 32 * resolution + 32;
    const backward = 63 * resolution + 63;
    const floor = 32;
    const sky = 63 * resolution + 32;

    request(1, [0, 1, -2]);
    assert.equal(result.type, 'geometry-guide-error');
    receive({ data: { id: 2, type: 'geometry-guide-init-receiver-scene', snapshot } });
    assert.equal(result.type, 'geometry-guide-receivers-ready');
    request(3, [0, 1, -2]);
    assert.equal(result.type, 'geometry-guide-point-depth-result');
    assert.equal(result.id, 3);
    assert.equal(result.resolution, resolution);
    assert.ok(result.depth instanceof Uint16Array);
    assert.equal(result.depth.length, resolution ** 2);
    assert.equal(transfers[0], result.depth.buffer);
    assert.equal(result.depth[forward], 65535);
    assert.equal(result.depth[sky], 65535);
    assert.ok(Math.abs(result.depth[floor] * range / 65535 - 1) < 0.01);

    request(4, [2, 1, -2]);
    assert.ok(Math.abs(result.depth[forward] * range / 65535 - 2) < 0.01);
    request(5, [2, 1, 2]);
    assert.ok(Math.abs(result.depth[backward] * range / 65535 - 2) < 0.01);
    request(6, [2, 1, -2], { range: 1.5 });
    assert.equal(result.depth[forward], 65535);
    request(7, [2, 1, -2], { resolution: 48 });
    assert.equal(result.depth.length, 48 ** 2);
    request(8, [2, 1, -2], { resolution: 128 });
    assert.equal(result.type, 'geometry-guide-error');
    request(9, [2, NaN, -2]);
    assert.equal(result.type, 'geometry-guide-error');
});

test('finished WeChat and Douyin builds can load a standalone neural probe Worker', async (t) => {
    const cwd = path.resolve(__dirname, '../..');
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cocos-neural-worker-'));
    t.after(() => fs.rm(temp, { recursive: true, force: true }));
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const placement = { min: [-2.5, 0.15, -2.5], max: [2.5, 2.8, 2.5], count: 8 };
    const options = { trainingCount: 24, heldoutCount: 4, epochs: 8, seed: 4211 };
    const expected = trainProbeVolume(roomWithDoor(), placement, options);

    for (const [platform, configuredWorkers, workersPath] of [
        ['WeChat', undefined, 'workers'],
        ['WeChat subpackage', { path: 'preload-workers', isSubpackage: true }, 'preload-workers'],
        ['Douyin', 'existing/workers', 'existing/workers'],
    ]) {
        await t.test(platform, async () => {
            const build = path.join(temp, platform);
            await fs.mkdir(build);
            const manifestPath = path.join(build, 'game.json');
            const baseConfig = { deviceOrientation: 'landscape' };
            const config = { ...baseConfig, workers: configuredWorkers };
            await fs.writeFile(manifestPath, JSON.stringify(config));
            const output = execFileSync(process.execPath, ['scripts/build-neural-probe-worker.cjs', '--minigame', build], {
                cwd, encoding: 'utf8',
            });
            assert.ok(output.includes(`${workersPath}/neural-probe.js`));
            assert.deepEqual(JSON.parse(await fs.readFile(manifestPath, 'utf8')), {
                ...baseConfig, workers: configuredWorkers ?? workersPath,
            });

            const replies = [];
            let onMessage;
            const filename = path.join(build, workersPath, 'neural-probe.js');
            vm.runInNewContext(await fs.readFile(filename, 'utf8'), {
                globalThis: null,
                worker: {
                    onMessage(listener) { onMessage = listener; },
                    postMessage(message) { replies.push(structuredClone(message)); },
                },
            }, { filename });

            const { positions, albedos, twoSided, lightDomain } = roomWithDoor();
            onMessage(structuredClone({
                type: 'train-volume',
                packaged: true,
                snapshot: { positions: positions.buffer, albedos: albedos.buffer, twoSided: twoSided.buffer, lightDomain },
                placement,
                options,
            }));
            const result = replies.pop();
            assert.equal(result.type, 'result');
            assert.ok(result.artifact.weights instanceof ArrayBuffer);
            assert.deepEqual(new Float32Array(result.artifact.weights), expected.weights);
            assert.deepEqual(result.artifact.validation.map(({ position, expected: buffer }) => ({
                position, expected: new Float32Array(buffer),
            })), expected.validation);
            assert.ok(replies.length && replies.every(({ type }) => type === 'progress'));
        });
    }
});
