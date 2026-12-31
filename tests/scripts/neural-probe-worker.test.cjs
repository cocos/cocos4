const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = '../../cocos/gi/light-probe/neural/';

test('spot occluder hints re-test each ray through doors, across walls and at segment endpoints', async () => {
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
    const proxy = buildTriangleProxy(roomWithDoor());
    const probe = [0, 1, -1];
    for (const [x, z, expected] of [[-2, 1, true], [-2.1, 1, true], [0, 1, false],
        [2, 1, true], [2, -0.5, false], [2, 0, false], [-2, 1, true], [0, 1, false]]) {
        assert.equal(proxy.occluded([x, 1, z], probe, 0), expected);
    }
    for (let i = 0; i < 2048; ++i) {
        const from = [3 * Math.sin(i * 0.03), 1.2 + Math.cos(i * 0.11), 2 * Math.cos(i * 0.07)];
        const to = [2 * Math.sin(i * 0.23), Math.cos(i * 0.05), -1.5];
        assert.equal(proxy.occluded(from, to, i % 4), proxy.occluded(from, to));
    }
});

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
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
    const scene = buildTriangleProxy(roomWithDoor());
    assert.equal(scene.occluded([0, 1, -2], [0, 1, 2]), false);
    assert.equal(scene.occluded([2, 1, -2], [2, 1, 2]), true);
    assert.equal(scene.occluded([2, 1, 2], [2, 1, -2]), true);
    assert.equal(scene.occludedDirection([0, 1, -2], [0, 0, 1]), false);
    assert.equal(scene.occludedDirection([2, 1, -2], [0, 0, 1]), true);
    assert.equal(scene.nearSurface([0, 0.01, 1], 0.1), true);
    assert.equal(scene.nearSurface([0, 1, 1], 0.1), false);
});

test('paired patches sample both equal-area halves of a triangle, even after single-sided patches', async () => {
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
    const triangle = [0, 0, 0, 0, 0, 1, 1, 0, 0];
    for (const mixed of [false, true]) {
        const scene = buildTriangleProxy({
            positions: Float32Array.from(mixed ? [...triangle, ...triangle.map((v, i) => i % 3 === 1 ? 1 : v)] : triangle),
            albedos: new Float32Array(mixed ? 6 : 3).fill(0.55),
            twoSided: Uint8Array.from(mixed ? [0, 1] : [1]),
            lightDomain: { min: [-1, -1, -1], max: [2, 2, 2] },
        }, { patchBudget: 255 });
        for (const { patches } of [scene, scene.spotlightProxy()]) {
            const paired = patches.filter(p => p.surfaceIndex === Number(mixed));
            let near = 0;
            for (let i = 0; i < paired.length; i += 2) {
                const [x, , z] = paired[i].point;
                assert.equal(paired[i + 1].point[0], x);
                assert.equal(paired[i + 1].point[2], z);
                assert.equal(paired[i + 1].normal[1], -paired[i].normal[1]);
                if ((x + z) ** 2 < 0.5) ++near;
            }
            assert.ok(paired.length > 0 && Math.abs(near - paired.length / 4) <= 1);
        }
    }
});

test('geometry guide keeps spot bounce through a doorway and darkens a sealed room', async () => {
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
    const { createProbeGeometryGuide, createReceiverGeometryScene } = await import(source + '../../transport/geometry-guide.mjs');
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

test('a tiny spotlight turn keeps both probe and receiver samples continuous across the former axis switch', async () => {
    const { createProbeGeometryGuide, createReceiverGeometryScene } = await import(source + '../../transport/geometry-guide.mjs');
    const scene = roomWithDoor();
    const probes = [[0, 0.3, -1], [1.2, 0.3, -1], [2, 0.3, -1]];
    const guide = createProbeGeometryGuide(scene, probes, { spotRays: 48 });
    const planar = createReceiverGeometryScene(scene).planarGuide;
    planar.prepare(probes.map(([x, , z]) => [x, 0.035, z, 0, 1, 0]));
    for (const solver of [guide, planar]) {
        const [before, after] = [0.899999, 0.900001].map(z => {
            const x = Math.sqrt(1 - z * z - 0.07 ** 2);
            return solver.evaluate([0, 1.32, -2, x, -0.07, z, 0.88, 0.36], 'spot', 19);
        });
        const energy = Math.hypot(...before);
        assert.ok(energy > 1e-6);
        assert.ok(Math.hypot(...after.map((value, i) => value - before[i])) < energy * 0.001);
    }
});

test('sampled first surface retains sidedness and directional light orientation', async () => {
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
    const { createProbeGeometryGuide } = await import(source + '../../transport/geometry-guide.mjs');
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

test('geometry guide keeps a near-wall point light from spiking on the second bounce', async () => {
    const { createProbeGeometryGuide, finishGeometryWork } = await import(source + '../../transport/geometry-guide.mjs');
    const scene = roomWithDoor();
    const probes = [[2, 1, -2]];
    const guide = createProbeGeometryGuide(scene, probes, { maximumBounces: 2 });
    const first = createProbeGeometryGuide(scene, probes, { maximumBounces: 1 });
    const reference = createProbeGeometryGuide(scene, probes, { maximumBounces: 2, raysPerProbe: 512 });
    const referenceFirst = createProbeGeometryGuide(scene, probes, { maximumBounces: 1, raysPerProbe: 512 });

    // At this distance from the wall a single floor-to-wall path used to supply
    // more than five times the entire second bounce of the denser angular grid.
    for (const z of [-0.2, -0.25, -0.3]) {
        const lamp = [1.5, 2.25, z];
        const one = first.evaluate(lamp, 'omni', 6);
        const both = guide.evaluate(lamp, 'omni', 6);
        const expectedOne = referenceFirst.evaluate(lamp, 'omni', 6)[0];
        const expectedTwo = reference.evaluate(lamp, 'omni', 6)[0] - expectedOne;
        // Isolate the second bounce in L0. A blanket reduction or dropping the
        // second bounce altogether must not pass even when the total looks close.
        const two = both[0] - one[0];
        assert.ok(expectedOne > 0 && expectedTwo > 0);
        assert.ok(Math.abs(one[0] - expectedOne) < 0.15 * expectedOne, `first bounce at z=${z}: ${one[0]} vs ${expectedOne}`);
        assert.ok(Math.abs(two - expectedTwo) < 0.5 * expectedTwo, `second bounce at z=${z}: ${two} vs ${expectedTwo}`);

        const steps = guide.evaluateSteps(lamp, 'omni', 6, undefined, true);
        let stage = steps.next();
        while (!stage.done && !stage.value) stage = steps.next();
        assert.equal(stage.done, false);
        assert.deepEqual(stage.value, one);
        assert.deepEqual(finishGeometryWork(steps), both);
    }
});

test('a close spotlight keeps the sampled first bounce and bounds secondary path spikes', async () => {
    const { createProbeGeometryGuide, finishGeometryWork } = await import(source + '../../transport/geometry-guide.mjs');
    const scene = roomWithDoor();
    const probes = [[2, 1, -2]];
    const guide = createProbeGeometryGuide(scene, probes, { maximumBounces: 2 });
    const first = createProbeGeometryGuide(scene, probes, { maximumBounces: 1 });
    const dense = createProbeGeometryGuide(scene, probes, { maximumBounces: 2, raysPerProbe: 512 });
    for (const z of [-0.2, -0.25, -0.3]) {
        const lamp = [1.5, 2.25, z, 0, -0.6, 0.8, 0.65, 0.36];
        const one = first.evaluate(lamp, 'spot', 6);
        const total = guide.evaluate(lamp, 'spot', 6);
        const reference = dense.evaluate(lamp, 'spot', 6);
        assert.ok(one[0] > 0 && total[0] > one[0]);
        assert.ok(Math.abs(total[0] - reference[0]) < 0.25 * reference[0]);
        const steps = guide.evaluateSteps(lamp, 'spot', 6, undefined, true);
        let stage = steps.next();
        while (!stage.done && !stage.value) stage = steps.next();
        assert.equal(stage.done, false);
        assert.deepEqual(stage.value, one);
        assert.deepEqual(finishGeometryWork(steps), total);
    }
});

test('geometry guide finds a narrow spotlight footprint between probe ray directions', async () => {
    const { createProbeGeometryGuide } = await import(source + '../../transport/geometry-guide.mjs');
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

test('spot aperture is applied once to probe and receiver paths, including a resumed low-ray preview', async () => {
    const { createProbeGeometryGuide, createReceiverGeometryScene, finishGeometryWork } = await import(source + '../../transport/geometry-guide.mjs');
    const room = roomWithDoor();
    const probes = [[0.35, 0.8, -0.5], [1.4, 1, -0.3]];
    const guide = createProbeGeometryGuide(room, probes, { raysPerProbe: 48, spotRays: 96, maximumBounces: 3 });
    const planar = createReceiverGeometryScene(room).planarGuide;
    planar.prepare(probes.map(([x, y, z]) => [x, y, z, 0, -1, 0]));
    const input = [0, 1.4, -1, 0, -1, 0, Math.cos(25 * Math.PI / 180), 0.36];
    const aperture = { radiusSquared: 19.26, normalization: 1.4 };
    const exact = guide.evaluate(input, 'spot', 21, undefined, aperture);
    const plane = planar.evaluate(input, 'spot', 21, aperture);
    assert.ok(exact[0] > 0 && exact[0] < guide.evaluate(input, 'spot', 21)[0] * 0.3);
    assert.ok(plane[0] > 0 && plane[0] < planar.evaluate(input, 'spot', 21)[0] * 0.3);
    const twice = { ...aperture, normalization: 2 * aperture.normalization };
    assert.deepEqual(guide.evaluate(input, 'spot', 21, undefined, twice), exact.map(v => v * 2));
    assert.deepEqual(planar.evaluate(input, 'spot', 21, twice), plane.map(v => v * 2));
    assert.deepEqual(finishGeometryWork(guide.evaluateSteps(input, 'spot', 21, undefined, true, 48, aperture)), exact);
    const point = input.slice(0, 3);
    assert.deepEqual(guide.evaluate(point, 'omni', 21, undefined, aperture), guide.evaluate(point, 'omni', 21));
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
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
    const { learnProbePlacement } = await import(source + '../placement/adaptive.mjs');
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
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
    const { learnProbePlacement } = await import(source + '../placement/adaptive.mjs');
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
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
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
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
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
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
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
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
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
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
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
    const legacy = trainProbeVolume(roomWithDoor(), placement, {
        ...options,
        sampleCache: { ...originalCache, version: 1 },
    });
    assert.equal(legacy.training.reusedSamples, 0);
    assert.deepEqual(legacy.weights, original.weights);
});

test('embedded browser Worker matches its source', () => {
    const cwd = path.resolve(__dirname, '../..');
    execFileSync(process.execPath, ['scripts/build-neural-probe-worker.cjs', '--check'], { cwd });
});

test('runtime-only Worker excludes training and preserves probe placement, shadowing and light transport', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const full = JSON.parse(bytes.match(/export const neuralProbeWorkerSource = (.+);/)[1]);
    const runtime = JSON.parse(bytes.match(/export const neuralProbeRuntimeWorkerSource = (.+);/)[1]);
    assert.match(full, /train-volume/);
    assert.doesNotMatch(runtime, /train-volume|heldoutTargets|adaptiveSampling|sampleCache|epochs/);
    assert.ok(runtime.length < full.length);
    function solve(code) {
        let receive;
        let result;
        vm.runInNewContext(code, {
            Float32Array, Uint8Array,
            worker: {
                onMessage(listener) { receive = listener; },
                postMessage(reply) { result = structuredClone(reply); },
            },
        });
        const snapshot = roomWithDoor();
        const placement = { min: [-2.5, 0.15, -2.5], max: [2.5, 2.8, 2.5], count: 8 };
        receive({ id: 1, type: 'geometry-guide-init', snapshot, options: { placement } });
        assert.equal(result.type, 'geometry-guide-ready', result.message);
        const { positions } = result;
        assert.equal(positions.length, placement.count);
        receive({ id: 2, type: 'geometry-guide-prepare-occlusion', snapshot, positions, receiverDistance: 6 });
        assert.equal(result.type, 'geometry-guide-occlusion-ready');
        const { occluders } = result;
        assert.ok(occluders.triangles.length);
        const poses = [{ input: [0, 1, -1], kind: 'omni', range: 6 },
            { input: [0, 1, -1, 0, -1, 0, 0.9, 0.3], kind: 'spot', range: 6 }];
        receive({ id: 3, type: 'geometry-guide-evaluate', poses });
        assert.equal(result.type, 'geometry-guide-result');
        const { values } = result;
        assert.ok(values.every(sh => sh.some(v => v > 0)));
        if (code === runtime) {
            receive({ type: 'train-volume' });
            assert.equal(result.type, 'error');
        }
        return { positions, occluders, values };
    }
    assert.deepEqual(solve(runtime), solve(full));
});

test('occlusion-only Worker preserves mini-game sessions, cached blockers and probe visibility without a solver', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const runtime = JSON.parse(bytes.match(/export const neuralProbeRuntimeWorkerSource = (.+);/)[1]);
    const occlusion = JSON.parse(bytes.match(/export const neuralProbeOcclusionWorkerSource = (.+);/)[1]);
    assert.doesNotMatch(occlusion, /train-volume|heldoutTargets|geometry-guide-(?:evaluate|init|bake-surface-cache)|spotlightProxy|rememberPath/);
    assert.ok(occlusion.length < runtime.length);
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
    const { createGeometrySurfaceCache, encodeGeometrySurfaceCache } = await import(source + '../../cache/surface/geometry-surface-cache.mjs');
    const snapshot = roomWithDoor();
    const cache = createGeometrySurfaceCache(snapshot);
    const expected = buildTriangleProxy(snapshot, { surfaceCache: cache }).packReceiverOccluders();
    const surfaceCache = encodeGeometrySurfaceCache(cache);
    assert.ok(surfaceCache);
    const packed = { positions: snapshot.positions.buffer, albedos: snapshot.albedos.buffer,
        twoSided: snapshot.twoSided.buffer, lightDomain: snapshot.lightDomain };
    const positions = [[0, 0.4, -1], [1, 0.7, 1]];
    const request = { id: 1, type: 'geometry-guide-prepare-occlusion', snapshot: packed, positions,
        receiverDistance: 6, packaged: true, surfaceCache };
    function run(code) {
        let receive;
        const replies = [];
        vm.runInNewContext(code, {
            ArrayBuffer, Float32Array, Uint8Array, Int32Array, Uint16Array,
            worker: {
                onMessage(listener) { receive = listener; },
                postMessage(reply) { replies.push(structuredClone(reply)); },
            },
        });
        receive({ probeSession: 5, payload: request });
        receive({ probeSession: 5, release: true });
        receive({ probeSession: 6, payload: { ...request, surfaceCache: undefined } });
        receive({ type: 'bake-probe-visibility', snapshot, positions, maxDistance: 6 });
        assert.equal(replies.length, 3);
        assert.equal(replies[0].probeSession, 5);
        assert.equal(replies[1].probeSession, 6);
        const { payload } = replies[0];
        assert.equal(payload.type, 'geometry-guide-occlusion-ready', payload.message);
        assert.equal(payload.surfaceCache.bvhHits, 1);
        assert.deepEqual(payload.occluders, replies[1].payload.occluders);
        assert.deepEqual(new Float32Array(payload.occluders.triangles), expected.triangles);
        assert.equal(replies[2].type, 'visibility');
        assert.ok(replies[2].visibility.depths.some(d => d < 65535));
        return replies;
    }
    assert.deepEqual(run(occlusion), run(runtime));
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
    const baseline = result.values[0].slice();
    const legacy = { ...pose, prediction: new Float32Array(baseline.length), confidence: 1 };
    receive({ data: { id: 11, type: 'geometry-guide-evaluate', poses: [legacy] } });
    assert.deepEqual(result.values[0], baseline, 'legacy predictions must not alter geometric lighting');
    receive({ data: { id: 3, type: 'geometry-guide-evaluate', poses: [{ ...pose, range: 0.2 }] } });
    assert.equal(result.id, 3);
    assert.ok(result.values[0].every(value => value === 0));

    // Same 8 input features, same prepared paths, different emitter sizes.
    const spot = { input: [0, 1, -1, 0, -1, 0, 0.9, 0.3], kind: 'spot', range: 6 };
    const aperture = { radiusSquared: 10, normalization: 1.2 };
    const poses = [spot, { ...spot, aperture }, { ...spot, aperture: { ...aperture, normalization: 2.4 } }];
    for (const packaged of [true, false]) {
        receive({ data: { id: 10, type: 'geometry-guide-evaluate', poses: JSON.parse(JSON.stringify(poses)), packaged } });
        assert.equal(result.type, 'geometry-guide-result');
        const [unit, finite, twice] = result.values.map(value => new Float32Array(value));
        assert.ok(finite[0] > 0 && finite[0] < unit[0]);
        assert.deepEqual(twice, finite.map(v => v * 2));
    }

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

    // Older clients may request GPU paths. Only transfer receiver data and
    // keep the Worker solver usable after the buffers have been detached.
    receive({ data: { id: 6, type: 'geometry-guide-init', snapshot, positions, receiverDistance: 6 } });
    receive({ data: { id: 7, type: 'geometry-guide-evaluate', poses: [pose] } });
    const reference = Array.from(result.values[0]);
    self.postMessage = (message, transfer) => { result = structuredClone(message, { transfer: Array.from(transfer) }); };
    receive({ data: { id: 8, type: 'geometry-guide-init', snapshot, positions, receiverDistance: 6, gpuData: true } });
    assert.equal(result.type, 'geometry-guide-ready');
    assert.equal(Object.hasOwn(result, 'gpuData'), false);
    assert.equal(Object.hasOwn(result.occluders, 'materials'), false);
    assert.equal(result.occluders.triangles.length, snapshot.positions.length);
    receive({ data: { id: 9, type: 'geometry-guide-evaluate', poses: [pose] } });
    assert.equal(result.type, 'geometry-guide-result');
    assert.deepEqual(Array.from(result.values[0]), reference);
});

test('browser geometry Worker yields the first bounce and waits for the draw acknowledgment', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const bundled = JSON.parse(bytes.match(/export const neuralProbeWorkerSource = (.+);/)[1]);
    class WorkerGlobalScope {}
    const self = new WorkerGlobalScope();
    const pendingSlices = [];
    const replies = new Map();
    let receive;
    self.addEventListener = (_, listener) => { receive = listener; };
    self.postMessage = (message, transfer) => {
        if (message.type !== 'geometry-guide-progress') replies.set(message.id, structuredClone(message, { transfer: Array.from(transfer) }));
    };
    vm.runInNewContext(bundled, { self, WorkerGlobalScope, Float32Array, Uint8Array, setTimeout: (callback) => pendingSlices.push(callback) });
    const drain = () => {
        for (let count = 0; pendingSlices.length; ++count) {
            assert.ok(count < 1_000, 'the Worker scheduler must become idle');
            pendingSlices.shift()();
        }
    };
    const snapshot = roomWithDoor();
    const positions = [[0, 0.4, -1], [1, 0.7, 1]];
    const pose = { input: [0, 1, -1], kind: 'omni', range: 6 };
    receive({ data: { id: 1, type: 'geometry-guide-init', snapshot, positions, receiverDistance: 6 } });
    assert.equal(replies.get(1).type, 'geometry-guide-ready');
    receive({ data: { id: 2, type: 'geometry-guide-evaluate', poses: [pose] } });

    const evaluate = { type: 'geometry-guide-evaluate', poses: [pose], cooperative: true, progressive: true };
    const resume = { type: 'geometry-guide-continue-bounces', resume: true };
    receive({ data: { ...evaluate, id: 3 } });
    assert.equal(replies.has(3), false);
    drain();
    const first = replies.get(3);
    assert.equal(first.type, 'geometry-guide-first-bounce');
    const { createProbeGeometryGuide } = await import(source + '../../transport/geometry-guide.mjs');
    const direct = createProbeGeometryGuide(snapshot, positions, { maximumBounces: 1 });
    assert.deepEqual(first.values[0], direct.evaluate(pose.input, pose.kind, pose.range));
    receive({ data: { ...resume, id: 99 } });
    drain();
    assert.equal(replies.get(3), first, 'unrelated requests must not resume a waiting geometry solve');
    receive({ data: { ...resume, id: 3 } });
    drain();
    assert.equal(replies.get(3).type, 'geometry-guide-result');
    assert.deepEqual(replies.get(3).values[0], replies.get(2).values[0]);

    receive({ data: { ...evaluate, id: 4 } });
    drain();
    assert.equal(replies.get(4).type, 'geometry-guide-first-bounce');
    receive({ data: { ...resume, id: 4, resume: false } });
    drain();
    assert.equal(replies.get(4).type, 'geometry-guide-cancelled');
});

test('browser geometry Worker prioritizes first bounces and interrupts deferred work between slices', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const bundled = JSON.parse(bytes.match(/export const neuralProbeWorkerSource = (.+);/)[1]);
    class WorkerGlobalScope {}
    const self = new WorkerGlobalScope();
    const pendingSlices = [];
    const replies = new Map();
    let receive;
    let now = 0;
    self.addEventListener = (_, listener) => { receive = listener; };
    self.postMessage = (message, transfer) => {
        if (message.type !== 'geometry-guide-progress') replies.set(message.id, structuredClone(message, { transfer: Array.from(transfer) }));
    };
    vm.runInNewContext(bundled, { self, WorkerGlobalScope, Float32Array, Uint8Array,
        Date: { now: () => (now += 10) }, setTimeout: (callback) => pendingSlices.push(callback) });
    const runSlice = () => {
        const callback = pendingSlices.shift();
        assert.ok(callback, 'expected a scheduled geometry slice');
        callback();
    };
    const drain = (done = () => !pendingSlices.length) => {
        for (let count = 0; !done(); ++count) {
            assert.ok(count < 1_000, 'the Worker scheduler must reach the requested stage');
            runSlice();
        }
    };
    const send = (data) => receive({ data });
    const snapshot = roomWithDoor();
    const positions = [[0, 0.4, -1], [1, 0.7, 1]];
    const pose = { input: [0, 1, -1], kind: 'omni', range: 6 };
    const move = { input: [0.5, 1, -1], kind: 'omni', range: 6 };
    const evaluate = { type: 'geometry-guide-evaluate' };
    const deferred = { ...evaluate, poses: [pose], cooperative: true, progressive: true, deferRefinement: true };
    const acknowledge = { type: 'geometry-guide-continue-bounces', resume: true };
    const interrupt = { ...acknowledge, resume: false, interrupt: true };
    const responseType = (id) => replies.get(id)?.type;
    send({ id: 1, type: 'geometry-guide-init', snapshot, positions, receiverDistance: 6 });
    assert.equal(responseType(1), 'geometry-guide-ready');
    send({ ...evaluate, id: 2, poses: [pose] });
    assert.equal(responseType(2), 'geometry-guide-result');

    send({ ...deferred, id: 3 });
    drain();
    assert.equal(responseType(3), 'geometry-guide-first-bounce');
    send({ ...acknowledge, id: 3 });
    runSlice();
    assert.equal(responseType(3), 'geometry-guide-first-bounce', 'refinement must still be in progress');
    send({ ...deferred, id: 4, poses: [move] });
    drain(() => replies.has(4));
    assert.equal(responseType(4), 'geometry-guide-first-bounce');
    assert.equal(responseType(3), 'geometry-guide-first-bounce', 'new first work must preempt incomplete refinement');
    send({ ...interrupt, id: 4 });
    drain();
    assert.equal(responseType(4), 'geometry-guide-cancelled', 'interrupt must dismiss a first result awaiting draw');
    assert.equal(responseType(3), 'geometry-guide-result');
    assert.deepEqual(new Uint8Array(replies.get(3).values[0].buffer), new Uint8Array(replies.get(2).values[0].buffer));

    send({ ...deferred, id: 5 });
    runSlice();
    send({ ...interrupt, id: 95 });
    assert.equal(responseType(95), undefined);
    send({ ...interrupt, id: 5 });
    drain();
    assert.equal(responseType(5), 'geometry-guide-cancelled', 'interrupt must dismiss an incomplete first solve');

    send({ ...deferred, id: 6 });
    drain();
    assert.equal(responseType(6), 'geometry-guide-first-bounce');
    send({ ...acknowledge, id: 6 });
    runSlice();
    send({ ...interrupt, id: 6 });
    drain();
    assert.equal(responseType(6), 'geometry-guide-cancelled', 'interrupt must dismiss a resumed refinement');

    send({ ...deferred, id: 7, deferRefinement: false });
    drain();
    send({ ...interrupt, id: 7 });
    assert.equal(responseType(7), 'geometry-guide-first-bounce', 'interrupt applies only to opted-in preview jobs');
    send({ ...acknowledge, id: 7, resume: false });
    assert.equal(responseType(7), 'geometry-guide-cancelled');
});

for (const name of ['neuralProbeWorkerSource', 'neuralProbeRuntimeWorkerSource', 'neuralProbeOcclusionWorkerSource']) {
    test(`${name} decodes compressed visibility without initializing a geometry field`, async () => {
        const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
        const bundled = JSON.parse(bytes.match(new RegExp(`export const ${name} = (.+);`))[1]);
        class WorkerGlobalScope {}
        const self = new WorkerGlobalScope();
        let receive;
        let reply;
        self.addEventListener = (_, listener) => { receive = listener; };
        self.postMessage = (message, transfer) => { reply = structuredClone(message, { transfer: Array.from(transfer) }); };
        vm.runInNewContext(bundled, { self, WorkerGlobalScope, ArrayBuffer });

        const { compressGeometrySurfaceCachePayload } = await import(source + '../../cache/codec/cache-blocks.mjs');
        const raw = new ArrayBuffer(8_192);
        new Uint8Array(raw).fill(11, 40);
        const header = new DataView(raw);
        header.setUint32(0, 0x5253504e, true);
        header.setUint32(4, 1, true);
        const compressed = compressGeometrySurfaceCachePayload(raw);
        assert.ok(compressed.byteLength < raw.byteLength);
        const request = { id: 1, type: 'geometry-guide-decode-receiver-cache' };
        receive({ data: { ...request, source: compressed } });
        assert.equal(reply.type, 'geometry-guide-receiver-cache-decoded');
        assert.deepEqual(new Uint8Array(reply.payload), new Uint8Array(raw));

        const corrupt = compressed.slice(0, -1);
        receive({ data: { ...request, id: 2, source: corrupt } });
        assert.equal(reply.type, 'geometry-guide-receiver-cache-decoded');
        assert.equal(reply.id, 2);
        assert.equal(reply.payload, undefined);
    });

    test(`${name} transfers exact blockers or a depth atlas without preparing light transport`, async () => {
        const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
        const bundled = JSON.parse(bytes.match(new RegExp(`export const ${name} = (.+);`))[1]);
        class WorkerGlobalScope {}
        const self = new WorkerGlobalScope();
        let receive;
        let reply;
        let transfers;
        self.addEventListener = (_, listener) => { receive = listener; };
        self.postMessage = (message, transfer) => { reply = message; transfers = Array.from(transfer); };
        vm.runInNewContext(bundled, { self, WorkerGlobalScope, Float32Array, Int32Array, Uint8Array, Uint16Array });
        const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
        const snapshot = roomWithDoor();
        const positions = [[0, 0.4, -1], [1, 0.7, 1]];
        const prepare = { id: 1, type: 'geometry-guide-prepare-occlusion', snapshot, positions, receiverDistance: 6 };
        receive({ data: prepare });
        assert.equal(reply.type, 'geometry-guide-occlusion-ready');
        assert.equal(reply.id, 1);
        const proxy = buildTriangleProxy(snapshot, { occlusionOnly: true });
        assert.equal('patches' in proxy, false);
        assert.equal('statistics' in reply, false);
        const expected = buildTriangleProxy(snapshot).packReceiverOccluders();
        const { bounds, links, triangles, surfaceBias } = reply.occluders;
        assert.deepEqual(bounds, expected.bounds);
        assert.deepEqual(links, expected.links);
        assert.deepEqual(triangles, expected.triangles);
        assert.equal(surfaceBias, expected.surfaceBias);
        assert.deepEqual(transfers, [bounds.buffer, links.buffer, triangles.buffer]);
        receive({ data: { id: 2, type: 'geometry-guide-evaluate', poses: [{ input: [0, 1, -1], kind: 'omni', range: 6 }] } });
        assert.equal(reply.type, 'geometry-guide-error');
        assert.match(reply.message, name === 'neuralProbeOcclusionWorkerSource'
            ? /Unsupported probe request in the occlusion Worker/ : /requires an initialized field/);

        // Exceed the exact-BVH copy bound using distant triangles outside the requested atlas range.
        const originalCount = snapshot.positions.length / 9;
        const triangleCount = 16_385;
        const expanded = { ...snapshot, positions: new Float32Array(triangleCount * 9),
            albedos: new Float32Array(triangleCount * 3), twoSided: new Uint8Array(triangleCount) };
        expanded.positions.set(snapshot.positions);
        expanded.albedos.set(snapshot.albedos);
        expanded.twoSided.set(snapshot.twoSided);
        for (let triangle = originalCount; triangle < triangleCount; ++triangle) {
            const x = triangle + 20;
            expanded.positions.set([x, 0, 20, x + 1, 0, 20, x, 1, 20], triangle * 9);
        }
        receive({ data: { ...prepare, id: 3, snapshot: expanded } });
        assert.equal(reply.type, 'geometry-guide-occlusion-ready');
        assert.equal(reply.occluders, undefined);
        const { resolution, maxDistance, depths } = reply.visibility;
        assert.equal(maxDistance, 6);
        assert.equal(depths.length, positions.length * resolution * resolution);
        assert.ok(depths.some(depth => depth < 65535));
        assert.deepEqual(transfers, [depths.buffer]);
        receive({ data: { ...prepare, id: 4, positions: [[0, NaN, 0]] } });
        assert.equal(reply.type, 'geometry-guide-error');
    });
}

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
    const { createReceiverGeometryScene } = await import(source + '../../transport/geometry-guide.mjs');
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
    const bundled = JSON.parse(bytes.match(/export const pointShadowWorkerSource = (.+);/)[1]);
    assert.doesNotMatch(bundled, /geometry-guide-evaluate|geometry-guide-prepare-occlusion|train-volume|trainSceneModel/);
    for (const match of bytes.matchAll(/export const neuralProbe\w*WorkerSource = (.+);/g)) {
        assert.doesNotMatch(JSON.parse(match[1]), /geometry-guide-point-depth/);
    }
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
    receive({ data: { id: 2, type: 'geometry-guide-init-receiver-scene', pointShadow: true, snapshot } });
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

    // The same BVH can serve two lights with different initial ranges. Near-wall
    // self-intersection bias must not come from whichever light built the tree.
    const nearWall = [2, 1, -0.00015];
    request(10, nearWall, { initialRange: 1 });
    const close = result.depth;
    assert.ok(close[forward] < 2);
    request(11, nearWall, { initialRange: 320 });
    assert.ok(result.depth[forward] > close[forward]);
    request(12, nearWall, { initialRange: 1 });
    assert.deepEqual(result.depth, close);

    // Keep a second wall behind the first one. A filtered nearest intersection must not hide a farther eligible hit.
    const walls = roomWithDoor();
    walls.positions = Float32Array.from([...walls.positions.slice(18), ...walls.positions.slice(18).map((v, i) => i % 3 === 2 ? v + 1 : v)]);
    walls.twoSided = new Uint8Array(8).fill(1);
    walls.albedos = new Float32Array(24);
    receive({ data: { id: 13, type: 'geometry-guide-init-receiver-scene', pointShadow: true, snapshot: walls, casterLayers: [4, 3, 4, 8, 8, 0] } });
    assert.equal(result.casterLayers, true);
    for (const [visibility, distance] of [[3, 2], [9, 3], [4, 2], [8, 3], [15, 2]]) {
        request(14, [2, 1, -2], { visibility });
        assert.ok(Math.abs(result.depth[forward] * range / 65535 - distance) < 0.01);
    }
    request(15, [2, 1, -2], { visibility: 1 });
    assert.equal(result.noCasters, true);
    request(16, [2, 1, -2], { visibility: 8 });
    assert.ok(Math.abs(result.depth[forward] * range / 65535 - 3) < 0.01);

    // Repeated faces may share depth only inside one visibility run. A later
    // caster keeps its original index even after earlier faces were skipped.
    const expected = result.depth;
    const repeated = new Float32Array(12 * 9);
    for (let i = 0; i < 8; ++i) repeated.set(walls.positions.subarray(0, 9), i * 9);
    repeated.set(walls.positions.subarray(36), 72);
    const copies = { ...walls, positions: repeated, albedos: new Float32Array(36), twoSided: new Uint8Array(12) };
    receive({ data: { id: 17, type: 'geometry-guide-init-receiver-scene', pointShadow: true,
        snapshot: copies, casterLayers: [4, 1, 0, 8, 2, 0, 12, 4, 0] } });
    request(18, [2, 1, -2], { visibility: 1 });
    const firstLayer = result.depth;
    assert.ok(firstLayer.some(d => d < 65535));
    request(19, [2, 1, -2], { visibility: 2 });
    assert.deepEqual(result.depth, firstLayer);
    request(20, [2, 1, -2], { visibility: 4 });
    assert.deepEqual(result.depth, expected);

});

test('mini-game Worker follows the active engine chunk and supports explicit build variants', async (t) => {
    const cwd = path.resolve(__dirname, '../..');
    const build = await fs.mkdtemp(path.join(os.tmpdir(), 'cocos-probe-variants-'));
    t.after(() => fs.rm(build, { recursive: true, force: true }));
    const directory = path.join(build, 'cocos-js');
    await fs.mkdir(directory);
    await fs.writeFile(path.join(build, 'game.json'), '{}');
    await fs.writeFile(path.join(directory, '_virtual_cc-old.js'), "send('train-volume')");
    await fs.writeFile(path.join(directory, '_virtual_cc-new.js'), "send('geometry-guide-prepare-occlusion')");
    const entry = path.join(directory, 'cc.js');
    const run = (...args) => execFileSync(process.execPath, ['scripts/build-neural-probe-worker.cjs', '--minigame', build, ...args],
        { cwd, encoding: 'utf8', stdio: 'pipe' });
    const read = () => fs.readFile(path.join(build, 'workers/neural-probe.js'), 'utf8');
    await fs.writeFile(entry, 'System.register(["./_virtual_cc-new.js"], function() {});');
    run();
    const occlusion = await read();
    assert.doesNotMatch(occlusion, /train-volume|geometry-guide-evaluate/);
    assert.match(occlusion, /geometry-guide-prepare-occlusion/);
    run('--occlusion-only', '--check');
    await fs.writeFile(path.join(directory, 'geometry.js'), "send('geometry-guide-evaluate')");
    await fs.appendFile(path.join(directory, '_virtual_cc-new.js'), ";require('./geometry.js')");
    run();
    const runtime = await read();
    assert.doesNotMatch(runtime, /train-volume/);
    assert.match(runtime, /geometry-guide-prepare-occlusion/);
    assert.match(runtime, /geometry-guide-evaluate/);
    run('--runtime-only', '--check');
    await fs.writeFile(entry, 'System.register(["./_virtual_cc-old.js"], function() {});');
    assert.throws(() => run('--check'), /stale neural probe Worker/);
    run();
    assert.match(await read(), /train-volume/);
    run('--runtime-only');
    assert.equal(await read(), runtime);
    await fs.writeFile(entry, 'System.register(["./_virtual_cc-new.js"], function() {});');
    run('--with-training');
    assert.match(await read(), /train-volume/);
    run('--occlusion-only');
    assert.equal(await read(), occlusion);
    assert.throws(() => run('--runtime-only', '--occlusion-only'), /Usage:/);
    assert.throws(() => run('--runtime-only', '--with-training'), /Usage:/);

    // A shadow-only game must not pay for SH, model training or any probe visibility cache.
    const snapshot = roomWithDoor();
    const { positions, albedos, twoSided, lightDomain } = snapshot;
    const packed = { positions: positions.buffer, albedos: albedos.buffer, twoSided: twoSided.buffer, lightDomain };
    const { buildTriangleProxy } = await import(source + '../../geometry/triangle-proxy.mjs');
    const { bakePointDepthFromProxy } = await import(source + '../../visibility/probe-visibility-bake.mjs');
    const position = [2, 1, -2];
    const expected = bakePointDepthFromProxy(buildTriangleProxy(snapshot), position, 6, 64);
    for (const command of ['', 'geometry-guide-prepare-occlusion', 'geometry-guide-evaluate', 'train-volume']) {
        await fs.writeFile(entry, `send('geometry-guide-point-depth');send('${command}')`);
        run();
        const code = await read();
        assert.match(code, /geometry-guide-point-depth/);
        if (!command) assert.doesNotMatch(code, /geometry-guide-prepare-occlusion/);
        if (command !== 'train-volume') assert.doesNotMatch(code, /train-volume/);
        if (!command || command === 'geometry-guide-prepare-occlusion') assert.doesNotMatch(code, /geometry-guide-evaluate/);
        let receive;
        let clock = 0;
        const replies = [];
        const ticks = [];
        const timed = command === 'train-volume';
        vm.runInNewContext(code, {
            ArrayBuffer,
            // Force a yield even on this tiny scene. Exercise both Worker timer modes.
            Date: { now: () => ++clock },
            setTimeout: timed ? (cb) => ticks.push(cb) : undefined,
            worker: {
                onMessage(listener) { receive = listener; },
                postMessage(message) {
                    if (message.probeGeometrySlice) ticks.push(() => receive(message));
                    else replies.push(structuredClone(message));
                },
            },
        });
        function send(probeSession, payload) {
            receive({ probeSession, payload: { id: 1, packaged: true, ...payload } });
            const reply = replies.shift();
            assert.equal(reply.probeSession, probeSession);
            return reply.payload;
        }
        const init = { type: 'geometry-guide-init-receiver-scene', pointShadow: true, snapshot: packed };
        const depth = { type: 'geometry-guide-point-depth', position, range: 6, resolution: 64, packaged: true };
        assert.equal(send(1, init).type, 'geometry-guide-receivers-ready');
        assert.equal(send(2, depth).type, 'geometry-guide-error');
        // An older engine does not understand progress messages or shadow permits.
        assert.deepEqual(new Uint16Array(send(1, depth).depth), expected);
        assert.equal(ticks.length, 0);
        depth.cooperative = true;
        receive({ probeSession: 1, payload: { ...depth, id: 2 } });
        receive({ probeSession: 1, payload: { ...depth, id: 3 } });
        assert.equal(ticks.length, 1);
        assert.equal(replies.length, 0);
        if (command) {
            const other = { type: 'geometry-guide-prepare-occlusion', snapshot: packed, positions: [position], receiverDistance: 6 };
            assert.equal(send(2, other).type, 'geometry-guide-occlusion-ready');
        }
        while (ticks.length && clock < 10000) ticks.shift()();
        const results = replies.filter(r => r.payload.type === 'geometry-guide-point-depth-result');
        assert.deepEqual(results.map(r => r.payload.id), [2, 3]);
        assert.ok(replies.some(r => r.payload.type === 'geometry-guide-progress'));
        for (const result of results) assert.deepEqual(new Uint16Array(result.payload.depth), expected);
        replies.length = 0;
        receive({ probeSession: 1, payload: { ...depth, id: 4 } });
        receive({ probeSession: 1, release: true });
        ticks.shift()();
        assert.equal(replies.length, 0);
        assert.equal(ticks.length, 0);
        assert.equal(send(1, depth).type, 'geometry-guide-error');
    }
});

test('mini-game Worker lookup follows a changed directory and leaves unrelated files intact', async (t) => {
    const cwd = path.resolve(__dirname, '../..');
    const build = await fs.mkdtemp(path.join(os.tmpdir(), 'cocos-probe-worker-path-'));
    t.after(() => fs.rm(build, { recursive: true, force: true }));
    const run = (...args) => execFileSync(process.execPath, ['scripts/build-neural-probe-worker.cjs', '--minigame', build, ...args],
        { cwd, encoding: 'utf8', stdio: 'pipe' });
    const manifest = path.join(build, 'game.json');
    const lookup = path.join(build, 'cc-neural-probe-worker.json');
    await fs.mkdir(path.join(build, 'cocos-js'));
    await fs.writeFile(path.join(build, 'cocos-js/cc.js'), "send('geometry-guide-point-depth')");
    await fs.writeFile(manifest, JSON.stringify({ workers: './custom/nested/' }));
    run('--with-training');
    const old = await fs.readFile(lookup, 'utf8');
    assert.equal(JSON.parse(old).path, 'custom/nested/neural-probe.js');
    const previous = path.join(build, JSON.parse(old).path);
    const training = await fs.readFile(previous, 'utf8');
    assert.match(training, /train-volume/);
    const sibling = path.join(build, 'custom/nested/game-worker.js');
    await fs.writeFile(sibling, 'game');
    await fs.writeFile(manifest, '{}');
    assert.throws(() => run('--check'), /stale neural probe Worker/);
    assert.equal(await fs.readFile(previous, 'utf8'), training);
    run();
    run('--check');
    await assert.rejects(fs.access(previous), { code: 'ENOENT' });
    assert.equal(await fs.readFile(sibling, 'utf8'), 'game');
    assert.equal(JSON.parse(await fs.readFile(lookup, 'utf8')).path, 'workers/neural-probe.js');
    // Keep an edited file even when it still carries the generator header.
    await fs.writeFile(previous, training + '// custom');
    await fs.writeFile(lookup, old);
    run();
    assert.equal(await fs.readFile(previous, 'utf8'), training + '// custom');
    // Migrate packages that predate the digest field.
    const legacy = JSON.parse(old);
    delete legacy.sha256;
    await fs.writeFile(previous, training);
    await fs.writeFile(lookup, JSON.stringify(legacy));
    run();
    await assert.rejects(fs.access(previous), { code: 'ENOENT' });
    await fs.writeFile(lookup, old);
    assert.throws(() => run('--check'), /stale neural probe Worker/);
    assert.equal(await fs.readFile(lookup, 'utf8'), old);
    await fs.writeFile(lookup, '{"user":true}');
    assert.throws(() => run(), /not generated by this script/);
    assert.equal(await fs.readFile(lookup, 'utf8'), '{"user":true}');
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
            const lookup = JSON.parse(await fs.readFile(path.join(build, 'cc-neural-probe-worker.json'), 'utf8'));
            assert.equal(lookup.path, `${workersPath}/neural-probe.js`);
            const filename = path.join(build, lookup.path);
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

test('mobile spotlight preview takes a shorter paired sample set and settles to the exact full solve', async () => {
    const { createProbeGeometryGuide } = await import(source + '../../transport/geometry-guide.mjs');
    const capture = roomWithDoor();
    const points = [[0, 0.4, -1], [1, 0.7, 1]];
    const aim = [0, 1, -1, 0, -1, 0, 0.85, 0.25];
    const first = createProbeGeometryGuide(capture, points, { maximumBounces: 1, spotRays: 48 }).evaluate(aim, 'spot', 6);
    for (const maximumBounces of [1, 2, 3]) {
        const guide = createProbeGeometryGuide(capture, points, { maximumBounces, spotRays: 96 });
        const complete = guide.evaluate(aim, 'spot', 6);
        const steps = guide.evaluateSteps(aim, 'spot', 6, undefined, true, 48);
        let previews = 0;
        for (let step = steps.next(); ; step = steps.next()) {
            if (step.done) {
                assert.deepEqual(step.value, complete);
                break;
            }
            if (!(step.value instanceof Float32Array)) continue;
            ++previews;
            assert.deepEqual(step.value, first);
            structuredClone(step.value, { transfer: [step.value.buffer] });
        }
        assert.equal(previews, 1);
    }
});

test('shared WeChat training yields to moving lights and releasing a training session cancels its remaining steps', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const bundled = JSON.parse(bytes.match(/export const neuralProbeWorkerSource = (.+);/)[1]);
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const { positions, albedos, twoSided, lightDomain } = roomWithDoor();
    const snapshot = { positions: positions.buffer, albedos: albedos.buffer, twoSided: twoSided.buffer, lightDomain };
    const placement = { min: [-2.5, 0.15, -2.5], max: [2.5, 2.8, 2.5], count: 8 };
    const probePositions = [-1, 1].flatMap(x => [0.2, 1].flatMap(y => [-1, 1].map(z => [x, y, z])));
    for (const timers of [true, false]) {
        const options = { trainingCount: 12, heldoutCount: 3, epochs: 4, localTransport: timers,
            lightKind: timers ? 'spot' : 'omni', probePositions };
        const expected = trainProbeVolume(roomWithDoor(), placement, options);
        const pending = [];
        const replies = [];
        let receive;
        let clock = 0;
        vm.runInNewContext(bundled, {
            ArrayBuffer,
            Date: { now: () => ++clock },
            ...(timers ? { setTimeout: fn => pending.push(fn) } : {}),
            worker: {
                onMessage(fn) { receive = fn; },
                postMessage(message) {
                    if (message.probeGeometrySlice) {
                        assert.equal(timers, false);
                        pending.push(() => receive(message));
                    } else replies.push(structuredClone(message));
                },
            },
        });
        const send = (probeSession, payload) => receive({ probeSession, payload: { packaged: true, ...payload } });
        const tick = () => {
            assert.equal(pending.length, 1);
            pending.shift()();
        };
        const train = { type: 'train-volume', snapshot, placement, options };
        send(2, { type: 'geometry-guide-init', snapshot, positions: [probePositions[0]], id: 1 });
        send(2, { type: 'geometry-guide-prepare-planar', sites: [], raysPerSite: 32, id: 9 });
        send(2, { type: 'geometry-guide-continue-bounces', resume: false, interrupt: true, expired: true, id: 9 });
        assert.ok(replies.some(m => m.payload.id === 9 && m.payload.type === 'geometry-guide-cancelled'));
        send(1, train);
        tick();
        assert.ok(replies.some(m => m.payload.type === 'progress'));
        send(2, { type: 'geometry-guide-evaluate', id: 2, cooperative: true,
            poses: [{ input: [0, 1, -1], kind: 'omni', range: 6 }] });
        while (!replies.some(m => m.payload.type === 'geometry-guide-result')) tick();
        assert.ok(!replies.some(m => m.payload.type === 'result'));
        send(3, train);
        tick();
        tick();
        assert.ok(!replies.some(m => m.probeSession === 3), 'two large training jobs must not run together');
        receive({ probeSession: 1, release: true });
        replies.length = 0;
        while (pending.length) tick();
        assert.ok(replies.every(m => m.probeSession === 3));
        const result = replies.pop().payload;
        assert.equal(result.type, 'result');
        assert.deepEqual(new Float32Array(result.artifact.weights), expected.weights);
        assert.deepEqual(result.artifact.validation.map(v => new Float32Array(v.expected)), expected.validation.map(v => v.expected));
    }
});

test('packaged Worker with native timers resumes cooperative slices without host messages', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const bundled = JSON.parse(bytes.match(/export const neuralProbeWorkerSource = (.+);/)[1]);
    const { createProbeGeometryGuide } = await import(source + '../../transport/geometry-guide.mjs');
    const snapshot = roomWithDoor();
    const { positions, albedos, twoSided, lightDomain } = snapshot;
    const packed = { positions: positions.buffer, albedos: albedos.buffer, twoSided: twoSided.buffer, lightDomain };
    const points = [[0, 0.4, -1]];
    const pose = { input: [0, 1, -1, 0, -1, 0, 0.85, 0.25], kind: 'spot', range: 6 };
    let receive;
    const replies = [];
    const timers = [];
    let now = 0;
    vm.runInNewContext(bundled, {
        ArrayBuffer,
        Date: { now: () => (now += 3) },
        setTimeout: fn => timers.push(fn),
        worker: {
            onMessage(listener) { receive = listener; },
            postMessage(message) {
                assert.equal(message.probeGeometrySlice, undefined);
                if (message.payload.type !== 'geometry-guide-progress') replies.push(message.payload);
            },
        },
    });
    const send = payload => receive({ probeSession: 1, payload: { packaged: true, id: 1, ...payload } });
    send({ type: 'geometry-guide-init', snapshot: packed, positions: points });
    assert.equal(replies.shift().type, 'geometry-guide-ready');
    send({ type: 'geometry-guide-evaluate', poses: [pose], cooperative: true, progressive: true,
        deferRefinement: true, previewSpotRays: 48 });
    assert.equal(timers.length, 1);
    while (timers.length) timers.shift()();
    const preview = replies.shift();
    assert.equal(preview.type, 'geometry-guide-first-bounce');
    const first = createProbeGeometryGuide(snapshot, points, { maximumBounces: 1, spotRays: 48 });
    assert.deepEqual(new Float32Array(preview.values[0]), first.evaluate(pose.input, pose.kind, pose.range));
    assert.equal(replies.length, 0);
    send({ type: 'geometry-guide-continue-bounces', resume: true });
    while (timers.length) timers.shift()();
    const full = replies.shift();
    assert.equal(full.type, 'geometry-guide-result');
    const guide = createProbeGeometryGuide(snapshot, points);
    assert.deepEqual(new Float32Array(full.values[0]), guide.evaluate(pose.input, pose.kind, pose.range));
});

test('packaged WeChat Worker solves probes and local receivers in isolated sessions on one host', async () => {
    const bytes = await fs.readFile(path.join(__dirname, source, 'worker-source.ts'), 'utf8');
    const bundled = JSON.parse(bytes.match(/export const neuralProbeRuntimeWorkerSource = (.+);/)[1]);
    const { createProbeGeometryGuide, createReceiverGeometryScene } = await import(source + '../../transport/geometry-guide.mjs');
    const snapshot = roomWithDoor();
    const { positions, albedos, twoSided, lightDomain } = snapshot;
    const packed = { positions: positions.buffer, albedos: albedos.buffer, twoSided: twoSided.buffer, lightDomain };
    const point = [0, 0.4, -1];
    const pose = { input: [0, 1, -1], kind: 'omni', range: 6 };
    let receive;
    const replies = [];
    function cloneLegacyMessage(value) {
        function check(item) {
            assert.equal(ArrayBuffer.isView(item), false, 'legacy packaged Worker cannot send typed-array views');
            if (item && typeof item === 'object' && !(item instanceof ArrayBuffer)) Object.values(item).forEach(check);
        }
        const copy = structuredClone(value);
        check(copy);
        return copy;
    }
    const resumes = [];
    let now = 0;
    let tick = 4;
    vm.runInNewContext(bundled, {
        ArrayBuffer,
        Date: { now: () => (now += tick) },
        worker: {
            onMessage(listener) { receive = listener; },
            postMessage(message) {
                if (message.probeGeometrySlice) resumes.push(message);
                else if (message.payload?.type !== 'geometry-guide-progress') replies.push(cloneLegacyMessage(message));
            },
        },
    });
    function dispatch(probeSession, data) {
        receive(cloneLegacyMessage({ probeSession, payload: { id: 1, packaged: true, ...data } }));
    }
    function send(probeSession, data) {
        dispatch(probeSession, data);
        const reply = replies.pop();
        assert.equal(reply.probeSession, probeSession);
        assert.equal(reply.payload.id, 1);
        return reply.payload;
    }

    const init = { type: 'geometry-guide-init', snapshot: packed, receiverDistance: 6 };
    let reply = send(1, { ...init, positions: [point] });
    assert.equal(reply.type, 'geometry-guide-ready');
    assert.equal(reply.deferredBounces, true);
    assert.ok(reply.occluders.bounds instanceof ArrayBuffer);
    assert.ok(reply.occluders.links instanceof ArrayBuffer);
    assert.equal(new Float32Array(reply.occluders.triangles).length, positions.length);
    // Two sessions intentionally reuse the same request ID and different probe layouts.
    reply = send(2, { ...init, positions: [point, [1, 0.7, 1]] });
    assert.equal(reply.statistics.probeCount, 2);
    const expected = createProbeGeometryGuide(snapshot, [point]).evaluate(pose.input, pose.kind, pose.range);
    const evaluate = { type: 'geometry-guide-evaluate', poses: [pose] };
    const pure = send(1, evaluate);
    assert.equal(pure.type, 'geometry-guide-result');
    assert.deepEqual(new Float32Array(pure.values[0]), expected);
    assert.ok(expected.some(value => value > 0));
    assert.equal(new Float32Array(send(2, evaluate).values[0]).length, 54);
    const legacy = { prediction: new Float32Array(expected.length).buffer, confidence: 1 };
    const ignored = send(1, { ...evaluate, poses: [{ ...pose, ...legacy }] });
    assert.deepEqual(new Float32Array(ignored.values[0]), expected);
    const moved = send(1, { ...evaluate, poses: [{ ...pose, input: [1, 1, -1] }] });
    assert.notDeepEqual(new Float32Array(moved.values[0]), expected);

    const occlusion = send(4, { ...init, type: 'geometry-guide-prepare-occlusion', positions: [point] });
    assert.equal(occlusion.type, 'geometry-guide-occlusion-ready');
    assert.ok(occlusion.occluders.bounds instanceof ArrayBuffer);
    assert.ok(occlusion.occluders.links instanceof ArrayBuffer);
    assert.equal(new Float32Array(occlusion.occluders.triangles).length, positions.length);
    assert.equal(send(4, evaluate).type, 'geometry-guide-error');
    assert.deepEqual(new Float32Array(send(1, evaluate).values[0]), expected);

    assert.equal(send(3, { type: 'geometry-guide-init-receiver-scene', snapshot: packed }).type, 'geometry-guide-receivers-ready');
    assert.doesNotMatch(bundled, /geometry-guide-point-depth/);
    const sites = [[0, 0.02, -1, 0, 1, 0], [1, 0.02, 1, 0, 1, 0]];
    const receiverInit = { type: 'geometry-guide-init-receiver-scene', snapshot: packed };
    for (const session of [5, 6, 7]) send(session, receiverInit);
    const boxPoints = Array.from({ length: 12 }, (_, i) => [point[0] + i / 12, point[1], point[2]]);
    dispatch(3, { type: 'geometry-guide-prepare-receivers', positions: boxPoints });
    dispatch(5, { type: 'geometry-guide-prepare-planar', sites, raysPerSite: 96 });
    dispatch(6, { type: 'geometry-guide-prepare-planar', sites, raysPerSite: 32 });
    dispatch(7, { type: 'geometry-guide-prepare-planar', sites, raysPerSite: 64 });
    receive(resumes.shift());
    assert.equal(replies.length, 0, 'local preparation has not published a partial result');
    dispatch(1, { ...evaluate, cooperative: true });
    assert.equal(replies.length, 0, 'mobile primary request also yields between slices');
    while (!replies.length && resumes.length) receive(resumes.shift());
    const first = replies.shift();
    assert.equal(first.probeSession, 1, 'main request overtakes in-progress receiver work');
    assert.deepEqual(new Float32Array(first.payload.values[0]), expected);
    receive({ probeSession: 7, release: true });
    while (resumes.length) receive(resumes.shift());
    assert.deepEqual(replies.splice(0).map(({ probeSession, payload }) => [probeSession, payload.type]), [
        [5, 'geometry-guide-planar-ready'], [6, 'geometry-guide-planar-ready'], [3, 'geometry-guide-receivers-ready'],
    ]);
    const spot = { ...pose, input: [0, 1, -1, 0, -1, 0, 0.85, 0.25], kind: 'spot' };
    const oneBounce = createProbeGeometryGuide(snapshot, [point], { maximumBounces: 1 });
    const allBounces = createProbeGeometryGuide(snapshot, [point]);
    for (const [id, light] of [pose, spot].entries()) {
        dispatch(1, { ...evaluate, id, poses: [light], cooperative: true, progressive: true });
        while (resumes.length) receive(resumes.shift());
        const preview = replies.shift();
        assert.equal(preview.payload.type, 'geometry-guide-first-bounce');
        assert.deepEqual(new Float32Array(preview.payload.values[0]), oneBounce.evaluate(light.input, light.kind, light.range));
        assert.equal(replies.length, 0, 'later bounces wait for a continuation after draw');
        dispatch(1, { id, type: 'geometry-guide-continue-bounces', resume: true });
        while (resumes.length) receive(resumes.shift());
        const full = replies.shift();
        assert.equal(full.payload.type, 'geometry-guide-result');
        assert.deepEqual(new Float32Array(full.payload.values[0]), allBounces.evaluate(light.input, light.kind, light.range));
    }
    dispatch(1, { ...evaluate, id: 8, cooperative: true, progressive: true });
    while (resumes.length) receive(resumes.shift());
    assert.equal(replies.shift().payload.type, 'geometry-guide-first-bounce');
    assert.deepEqual(send(1, evaluate).values.map(value => new Float32Array(value)), [expected]);
    dispatch(1, { id: 8, type: 'geometry-guide-continue-bounces', resume: false });
    assert.equal(replies.shift().payload.type, 'geometry-guide-cancelled');
    assert.equal(resumes.length, 0);

    // A sub-budget first bounce needs no Worker -> host timer -> Worker trip.
    tick = 0;
    const deferred = { ...evaluate, cooperative: true, progressive: true, deferRefinement: true };
    const resume = { type: 'geometry-guide-continue-bounces', resume: true };
    const interrupt = { ...resume, resume: false, interrupt: true };
    for (const [id, light] of [pose, spot].entries()) {
        dispatch(1, { ...deferred, id, poses: [{ ...light, ...legacy }] });
        assert.equal(resumes.length, 0);
        const first = replies.shift().payload;
        assert.equal(first.type, 'geometry-guide-first-bounce');
        const reference = oneBounce.evaluate(light.input, light.kind, light.range);
        assert.deepEqual(new Float32Array(first.values[0]), reference);
        dispatch(1, { ...resume, id });
        assert.equal(resumes.length, 1, 'higher bounces still run in a separate cooperative slice');
        receive(resumes.shift());
        const full = replies.shift().payload;
        assert.equal(full.type, 'geometry-guide-result');
        assert.deepEqual(new Float32Array(full.values[0]), allBounces.evaluate(light.input, light.kind, light.range));
    }
    dispatch(1, { ...deferred, id: 20 });
    assert.equal(replies.shift().payload.type, 'geometry-guide-first-bounce');
    dispatch(1, { ...resume, id: 20 });
    tick = 4;
    receive(resumes.shift());
    assert.equal(replies.length, 0);
    dispatch(2, { ...interrupt, id: 20 });
    assert.equal(replies.length, 0, 'a stale session must not cancel another volume');
    dispatch(1, { ...interrupt, id: 20 });
    assert.equal(replies.shift().payload.type, 'geometry-guide-cancelled');
    while (resumes.length) receive(resumes.shift());
    assert.equal(replies.length, 0, 'cancelled refinements cannot publish');
    dispatch(1, { ...deferred, id: 21, poses: [spot] });
    assert.equal(resumes.length, 1);
    dispatch(1, { ...interrupt, id: 21 });
    while (resumes.length) receive(resumes.shift());
    assert.equal(replies.shift().payload.type, 'geometry-guide-cancelled');

    dispatch(3, { type: 'geometry-guide-evaluate-receivers', poses: [pose, spot] });
    for (const session of [5, 6]) dispatch(session, { type: 'geometry-guide-evaluate-planar', poses: [pose, spot] });
    while (resumes.length) receive(resumes.shift());
    assert.equal(replies.length, 3);
    for (const { probeSession, payload } of replies.splice(0)) {
        let local;
        if (probeSession === 3) local = createProbeGeometryGuide(snapshot, boxPoints, { raysPerProbe: 256 });
        else {
            local = createReceiverGeometryScene(snapshot).planarGuide;
            local.prepare(sites, probeSession === 5 ? 96 : 32);
        }
        assert.equal(payload.type, 'geometry-guide-result');
        assert.deepEqual(payload.values.map(value => new Float32Array(value)),
            [pose, spot].map(({ input, kind, range }) => local.evaluate(input, kind, range)));
    }

    const bake = send(8, {
        type: 'geometry-guide-bake-surface-cache',
        snapshot: packed,
        positions: [point],
        sites: { boxes: [point], fine: sites, coarse: sites },
        fineRayCount: 96,
    });
    assert.equal(bake.type, 'geometry-guide-surface-cache-ready');
    assert.ok(bake.cache instanceof ArrayBuffer);
    const rebaked = send(8, {
        type: 'geometry-guide-bake-surface-cache',
        snapshot: packed,
        positions: [point],
        sites: { boxes: [point], fine: sites, coarse: sites },
        fineRayCount: 96,
        surfaceCache: bake.cache,
    });
    assert.equal(rebaked.statistics.probeHits, 2);
    assert.equal(rebaked.statistics.planarHits, 4);
    assert.deepEqual(new Uint8Array(rebaked.cache), new Uint8Array(bake.cache));
    const cached = send(9, { ...init, positions: [point], surfaceCache: bake.cache });
    assert.equal(cached.statistics.surfaceCache.bvhHits, 1);
    assert.equal(cached.statistics.surfaceCache.probeHits, 1);
    assert.deepEqual(new Float32Array(send(9, evaluate).values[0]), expected);
    send(10, receiverInit);
    dispatch(10, { type: 'geometry-guide-prepare-receivers', positions: [point] });
    while (resumes.length) receive(resumes.shift());
    assert.equal(replies.pop().payload.surfaceCacheHits, 1);

    // Switching off must bypass the asset even while the old cached sessions are still alive.
    const uncached = send(11, { ...init, positions: [point], surfaceCache: null });
    assert.equal(uncached.statistics.surfaceCache, undefined);
    assert.deepEqual(new Float32Array(send(11, evaluate).values[0]), expected);
    send(12, { ...receiverInit, surfaceCache: null });
    dispatch(12, { type: 'geometry-guide-prepare-receivers', positions: [point] });
    dispatch(12, { type: 'geometry-guide-prepare-planar', sites, raysPerSite: 96 });
    while (resumes.length) receive(resumes.shift());
    assert.deepEqual(replies.splice(0).map(({ payload }) => payload.surfaceCacheHits), [0, 0]);
    const darkAlbedos = new Float32Array(albedos.length);
    const occlusionInit = {
        ...init, type: 'geometry-guide-prepare-occlusion', positions: [point],
        snapshot: { ...packed, albedos: darkAlbedos.buffer },
    };
    const uncachedOcclusion = send(13, occlusionInit);
    const cachedOcclusion = send(13, {
        ...occlusionInit, surfaceCache: bake.cache,
    });
    assert.equal(uncachedOcclusion.surfaceCache, undefined);
    assert.equal(cachedOcclusion.surfaceCache.bvhHits, 1);
    assert.equal(cachedOcclusion.surfaceCache.entryCount, 0);
    assert.deepEqual(cachedOcclusion.occluders, uncachedOcclusion.occluders);

    // A material edit must not reuse transport captured with the old reflectance.
    const stale = send(8, { ...init, snapshot: { ...packed, albedos: darkAlbedos.buffer }, positions: [point], surfaceCache: bake.cache });
    assert.equal(stale.statistics.surfaceCache, undefined);
    assert.deepEqual(new Float32Array(send(8, evaluate).values[0]), new Float32Array(expected.length));
    assert.deepEqual(new Float32Array(send(1, evaluate).values[0]), expected);

    receive({ probeSession: 1, release: true });
    assert.equal(send(1, evaluate).type, 'geometry-guide-error');
    assert.equal(new Float32Array(send(2, evaluate).values[0]).length, 54);
});

test('local transport has no unlit bias, honours range and never pops at the training bounds', async () => {
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const { predictLight } = await import(source + 'model-format.mjs');
    const { validateLocalTransport, localTransportFormat } = await import(source + 'local-transport-worker.mjs');
    const placement = { min: [-2.5, 0.15, -2.5], max: [2.5, 2.8, 2.5], count: 8 };
    const probes = Array.from({ length: 8 }, (_, i) => [i & 1 ? 2 : -2, i & 2 ? 2 : 1, i & 4 ? -1 : 1]);
    for (const lightKind of ['omni', 'spot']) {
        const options = { lightKind, localTransport: true, trainingCount: 32, heldoutCount: 4, probePositions: probes };
        const asset = trainProbeVolume(roomWithDoor(), placement, options);
        assert.equal(asset.format, localTransportFormat);
        assert.ok(validateLocalTransport(asset.weights, 8, asset.layers));
        for (const { position, expected } of asset.validation) assert.deepEqual(predictLight(asset, position), expected);
        const pose = x => lightKind === 'spot' ? [x, 1, 1, 0, -1, 0, 0.75, 0.2] : [x, 1, 1];
        const a = predictLight(asset, pose(2 - 1e-6), 4);
        const b = predictLight(asset, pose(2 + 1e-6), 4);
        assert.ok(a.some(value => value > 1e-4));
        assert.ok(b.every((value, i) => Math.abs(a[i] - value) < 1e-5));
        assert.ok(predictLight(asset, pose(2), 0.05).every(value => value === 0));
        assert.ok(predictLight(asset, pose(2), 0).every(value => value === 0));
        assert.ok(predictLight(asset, pose(40), 4).every(value => value === 0));
        const black = roomWithDoor();
        black.albedos.fill(0);
        const dark = trainProbeVolume(black, placement, options);
        assert.ok(validateLocalTransport(dark.weights, 8, dark.layers));
        assert.ok(predictLight(dark, pose(2), 4).every(value => value === 0));
    }
});

test('local training reuses only compatible samples, excludes holdouts and checks the previous fit', async () => {
    const { trainProbeVolume } = await import(source + 'worker.mjs');
    const placement = { min: [-2.5, 0.15, -2.5], max: [2.5, 2.8, 2.5], count: 8 };
    const options = { localTransport: true, trainingCount: 32, heldoutCount: 6, epochs: 3 };
    let cache;
    const model = trainProbeVolume(roomWithDoor(), placement, options, undefined, c => { cache = c; });
    const extra = [0.11, 1, 0.61];
    let updated;
    const fit = trainProbeVolume(roomWithDoor(), placement, {
        ...options, sampleCache: cache, previousWeights: model.weights, probePositions: model.placement.positions,
        focusPoses: [extra, extra, cache.heldoutPoses[0]],
    }, undefined, c => { updated = c; });
    assert.equal(fit.training.newSamples, 1);
    assert.equal(fit.training.reusedSamples, 32);
    assert.equal(fit.training.previousHeldoutDiffuseRmse, model.metrics.heldoutDiffuseRmse);
    assert.deepEqual(updated.heldoutTargets, cache.heldoutTargets);
    const wrongTeacher = trainProbeVolume(roomWithDoor(), placement, {
        ...options, sampleCache: { ...cache, recipe: { ...cache.recipe, localTransport: false } },
    });
    assert.equal(wrongTeacher.training.reusedSamples, 0);
    assert.deepEqual(wrongTeacher.weights, model.weights);
});
