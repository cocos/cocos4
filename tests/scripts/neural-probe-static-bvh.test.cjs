const assert = require('node:assert/strict');
const test = require('node:test');

const geometry = '../../cocos/gi/geometry/';

test('triangle BVH queries and restored trees use original triangle indices without lighting data', async () => {
    const { buildStaticTriangleBVH } = await import(geometry + 'static-triangle-bvh.mjs');
    const vertices = [0, 0, 0, 0, 0, 0, 0, 0, 0]; // degenerate, excluded from the hierarchy
    for (let z = 10; z >= 1; --z) vertices.push(0, 0, z, 1, 0, z, 0, 1, z);
    const positions = Float32Array.from(vertices);
    const tree = buildStaticTriangleBVH(positions, 0.001);
    const packed = { order: tree.order.slice(0, tree.validCount), ...tree.packNodes() };
    const restored = buildStaticTriangleBVH(positions, 0.001, packed);
    assert.equal(restored.restored, true);
    for (const bvh of [tree, restored]) {
        assert.equal(bvh.validCount, 10);
        const point = [0.2, 0.2, 0];
        const hit = {};
        assert.equal(bvh.firstHitDistance(point, [0, 0, 1], 12, hit), 1);
        assert.equal(hit.triangle, 10);
        assert.equal(bvh.surfaceDistance(point), 1);
        assert.equal(bvh.surfaceDistance(point, 0.5), 0.5);
        assert.equal(bvh.occluded(point, [0.2, 0.2, 2], 0), true);
        // Same coherence slot: the hint from the previous segment must be retested.
        assert.equal(bvh.occluded(point, [0.2, 0.2, 1], 0), false);
        assert.equal(bvh.occluded(point, [0.2, 0.2, 1.0001], 0), false);
        assert.equal(bvh.occluded(point, [0.2, 0.2, 1.001], 0), true);
        assert.equal(bvh.occluded(point, [2, 2, 2], 0), false);
    }
    packed.order[0] = 0;
    assert.equal(buildStaticTriangleBVH(positions, 0.001, packed).restored, false);
    assert.throws(() => buildStaticTriangleBVH(new Float32Array(10)));
    assert.throws(() => buildStaticTriangleBVH(new Float32Array(9)));
});

test('split and interleaved geometry use the same clipping, backface and edge rules', async () => {
    const { intersectsRayBounds, intersectsSegmentTriangle } = await import(geometry + 'ray-intersection-worker.mjs');
    const positions = new Float32Array([0, 0, 1]);
    const edges = new Float32Array([1, 0, 0, 0, 1, 0]);
    const packed = new Float32Array([7, ...positions, ...edges]);
    const bounds = new Float32Array([7, 0, 0, 1, 1, 1, 1]);
    for (const [x, y, z, dz, expected] of [
        [0.5, 0.5, 0, 2, true],
        [0.5, 0.50000001, 0, 2, true],
        [0.5, 0.50001, 0, 2, false],
        [0.5, 0.5, 2, -2, true],
        [0.5, 0.5, 0, 1, false],
        [0.5, 0.5, 1, 1, false],
    ]) {
        const start = [x, y, z];
        const delta = [0, 0, dz];
        assert.equal(intersectsSegmentTriangle(start, delta, positions, 0, edges, 0, 0.001), expected);
        assert.equal(intersectsSegmentTriangle(start, delta, packed, 1, packed, 4, 0.001), expected);
    }
    assert.equal(intersectsRayBounds([0, 0, 0], [0, 0, 1], bounds, 1, 0, 1), true);
    assert.equal(intersectsRayBounds([2, 0, 0], [0, 0, 1], bounds, 1, 0, 1), false);
    assert.equal(intersectsRayBounds([0, 0, 0], [0, 0, 1], bounds, 1, 0, 0.999), false);
});

test('preorder skips missed subtrees without changing the saved child links', async () => {
    const { buildStaticTriangleBVH } = await import(geometry + 'static-triangle-bvh.mjs');
    const vertices = [];
    for (let x = 0; x < 128; ++x) vertices.push(x, 0, 1, x + 0.75, 0, 1, x, 1, 1);
    const positions = Float32Array.from(vertices);
    const source = buildStaticTriangleBVH(positions);
    const saved = { order: source.order, ...source.packNodes() };
    const restored = buildStaticTriangleBVH(positions, 0, saved);
    assert.equal(restored.restored, true);
    assert.deepEqual(restored.packNodes(), source.packNodes());
    for (const tree of [source, restored]) {
        for (const x of [127, 0, 61, 93, 30]) {
            const point = [x + 0.1, 0.1, 0];
            const hit = {};
            assert.equal(tree.firstHitDistance(point, [0, 0, 1], 2, hit), 1);
            assert.equal(hit.triangle, x);
            assert.equal(tree.occluded(point, [point[0], point[1], 2], 0), true);
            assert.equal(tree.occluded(point, [point[0], point[1], 0.5], 0), false);
            assert.equal(tree.surfaceDistance(point), 1);
        }
    }
    saved.links[3] = 2;
    assert.equal(buildStaticTriangleBVH(positions, 0, saved).restored, false);
});

test('nearest depth preserves near and far slabs in all octants and on parallel edges', async () => {
    const { buildStaticTriangleBVH } = await import(geometry + 'static-triangle-bvh.mjs');
    const vertices = [];
    for (const z of [-5, -4, -3, -2, -1, 1, 2, 3, 4, 5]) {
        vertices.push(-2, -2, z, 2, -2, z, 0, 2, z);
    }
    const tree = buildStaticTriangleBVH(Float32Array.from(vertices));
    const excluded = new Uint8Array(10);
    excluded[4] = excluded[5] = 1;
    for (const x of [-0.25, 0, 0.25]) for (const y of [-0.25, -0, 0.25]) for (const z of [-1, 1]) {
        const ray = [x, y, z];
        const hit = {};
        assert.equal(tree.firstHitDistance([0, 0, 0], ray, 10, hit), 1);
        assert.equal(hit.triangle, z > 0 ? 5 : 4);
        assert.equal(tree.firstHitDistance([0, 0, 0], ray, 10, hit, 0, excluded), 2);
        assert.equal(hit.triangle, z > 0 ? 6 : 3);
        assert.equal(tree.firstHitDistance([0, 0, 0], ray, 0.5), 0.5);
    }
    assert.equal(tree.firstHitDistance([-2, -2, 0], [-0, 0, 1], 10), 1);
    assert.equal(tree.firstHitDistance([-3, -2, 0], [0, 0, 1], 10), 10);
});
