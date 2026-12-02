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

test('embedded browser Worker matches its source', () => {
    const cwd = path.resolve(__dirname, '../..');
    execFileSync(process.execPath, ['scripts/build-neural-probe-worker.cjs', '--check'], { cwd });
});
