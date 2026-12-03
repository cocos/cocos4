const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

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
        const model = trainProbeVolume(roomWithDoor(), placement, { ...options, lightKind });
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

test('embedded browser Worker matches its source', () => {
    const cwd = path.resolve(__dirname, '../..');
    execFileSync(process.execPath, ['scripts/build-neural-probe-worker.cjs', '--check'], { cwd });
});
