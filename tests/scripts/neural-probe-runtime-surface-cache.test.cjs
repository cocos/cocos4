const test = require('node:test');
const assert = require('node:assert/strict');

const root = '../../cocos/gi/light-probe/neural/';

async function fixture() {
    const { buildTriangleProxy } = await import(root + '../../geometry/triangle-proxy.mjs');
    const { createGeometrySurfaceCache, encodeGeometrySurfaceCache, decodeGeometrySurfaceCache } =
        await import(root + '../../cache/surface/geometry-surface-cache.mjs');
    const snapshot = {
        positions: Float32Array.of(0, 0, 0, 0, 0, 1, 1, 0, 0),
        albedos: Float32Array.of(0.7, 0.6, 0.5),
        twoSided: Uint8Array.of(1),
        lightDomain: { min: [-1, -1, -1], max: [2, 2, 2] },
    };
    const authored = createGeometrySurfaceCache(snapshot);
    buildTriangleProxy(snapshot, { surfaceCache: authored });
    const site = [0, 0.25, 0.5];
    const plane = [...site, 0, 1, 0];
    const step = ray => Uint8Array.of(ray, 0, 0, 0);
    authored.rememberProbe(site, 96, 3, step(1));
    authored.rememberProbe([-0, 0.25, 0.5], 96, 3, step(2));
    authored.rememberProbe([0, 0.25 + 1e-10, 0.5], 96, 3, step(3));
    authored.rememberProbe(site, 96, 2, new Uint8Array());
    authored.rememberProbe(site, 256, 3, step(4));
    for (const rays of [32, 64, 96]) authored.rememberPlanar(plane, rays, step(rays / 8), 2);
    // Include many tightly spaced positions and force slot collisions.
    for (let i = 1; i <= 256; ++i) authored.rememberProbe([i / 512, 0.25, 0.5], 256, 3, step(i - 1));
    const payload = encodeGeometrySurfaceCache(authored);
    const restore = (runtimePaths, bytes = payload) => decodeGeometrySurfaceCache(bytes, snapshot, { runtimePaths });
    return { authored, snapshot, restore, payload, site, plane };
}

test('Worker path projections retain only the selected solvers and replay exact packed records', async () => {
    const { authored, snapshot, restore } = await fixture();
    const roles = {
        all: () => true,
        main: r => r.kind === 0 && r.rays === 96,
        box: r => r.kind === 0 && r.rays === 256,
        coarse: r => r.kind === 1 && r.rays === 32,
        fine: r => r.kind === 1,
        geometry: r => r.kind === 0 ? r.rays === 96 : r.rays === 32,
    };
    for (const [role, includes] of Object.entries(roles)) {
        const cache = restore(role);
        assert.equal(cache.snapshot, snapshot);
        let count = 0;
        let bytes = 0;
        for (const record of authored.entries.values()) {
            const { kind, site, rays, bounces, paths } = record;
            const result = kind ? cache.findPlanar(site, rays, bounces) : cache.findProbe(site, rays, bounces);
            assert.deepEqual(result, includes(record) ? paths : undefined);
            if (includes(record)) {
                ++count;
                bytes += paths.length;
            }
        }
        assert.equal(cache.statistics.entryCount, count);
        assert.equal(cache.statistics.pathBytes, bytes);
        assert.equal(cache.entries.size, 0, 'lookups do not materialize authoring records');
        if (role !== 'all') {
            const packed = cache.runtimePaths.bytes;
            assert.equal(packed.buffer.byteLength, packed.byteLength, 'subset must release the complete payload');
        }
    }
    const authoring = restore(undefined);
    assert.notEqual(authoring.snapshot.positions, snapshot.positions);
    assert.deepEqual(authoring.entries, authored.entries);
});

test('compact Workers preserve zero-length hits and accept new sites without replacing baked paths', async () => {
    const { restore, site, plane } = await fixture();
    const cache = restore('main');
    assert.equal(cache.findProbe(site, 96, 2).byteLength, 0);
    assert.equal(cache.findProbe(site, 96.5, 3), undefined);
    assert.equal(cache.findProbe(site, 96, 3.5), undefined);
    assert.equal(cache.findProbe([0, 0.25, 0.5 + 1e-13], 96, 3), undefined);
    const count = cache.statistics.entryCount;
    cache.rememberProbe(site, 96, 3, new Uint8Array());
    assert.equal(cache.findProbe(site, 96, 3)[0], 1);
    const extra = Uint8Array.of(4, 0, 0, 0);
    cache.rememberPlanar(plane, 64, extra);
    assert.equal(cache.statistics.entryCount, count + 1);
    assert.deepEqual(cache.findPlanar(plane, 64), extra);
    cache.discardPaths();
    assert.equal(cache.statistics.entryCount, 0);
    assert.equal(cache.statistics.pathBytes, 0);
    assert.equal(cache.findPlanar(plane, 64), undefined);
    assert.equal(cache.findProbe(site, 96, 3), undefined);
});

test('a Worker decoding a legacy raw cache never pins caller-owned bytes', async () => {
    const { restore, site, payload } = await fixture();
    const { decompressGeometrySurfaceCachePayload } = await import(root + '../../cache/codec/cache-blocks.mjs');
    const raw = decompressGeometrySurfaceCachePayload(payload, 84, 32 * 1024 * 1024);
    const cache = restore('all', raw);
    new Uint8Array(raw).fill(0);
    assert.equal(cache.findProbe(site, 96, 3)[0], 1);
});
