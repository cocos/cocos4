const assert = require('node:assert/strict');
const test = require('node:test');

const source = '../../cocos/gi/light-probe/neural/';

function room() {
    const positions = [];
    function quad(a, b, c, d) {
        positions.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
    const w = 8192;
    quad([w - 3, 0, -3], [w - 3, 0, 3], [w + 3, 0, 3], [w + 3, 0, -3]);
    quad([w - 3, 3, -3], [w - 3, 3, 3], [w + 3, 3, 3], [w + 3, 3, -3]);
    quad([w - 3, 0, -3], [w - 3, 3, -3], [w - 3, 3, 3], [w - 3, 0, 3]);
    quad([w + 3, 0, -3], [w + 3, 3, -3], [w + 3, 3, 3], [w + 3, 0, 3]);
    quad([w - 3, 0, -3], [w - 3, 3, -3], [w + 3, 3, -3], [w + 3, 0, -3]);
    quad([w - 3, 0, 3], [w - 3, 3, 3], [w + 3, 3, 3], [w + 3, 0, 3]);
    quad([w - 3, 0, 0], [w - 0.75, 0, 0], [w - 0.75, 3, 0], [w - 3, 3, 0]);
    quad([w + 0.75, 0, 0], [w + 3, 0, 0], [w + 3, 3, 0], [w + 0.75, 3, 0]);
    const triangleCount = positions.length / 9;
    return {
        positions: Float32Array.from(positions),
        albedos: Float32Array.from({ length: triangleCount * 3 }, (_, i) => (i % 7 + 4) / 11),
        twoSided: new Uint8Array(triangleCount).fill(1),
        lightDomain: { min: [w - 3, 0.04, -3], max: [w + 3, 3, 3] },
    };
}

const probes = [[8192.123456789, 0.31, -1.5], [8192, 0.73, 1.5]];
const boxes = [[8193.123456789, 0.11, 0.5], [8192, 0.578, -1.5]];
const planar = [[8192.123456789, 0.01, 1.5, 0, 1, 0], [8192, 1.5, 0.2, 0, -1, 1]];
const lamps = [
    { input: [8192, 1.3, -1], kind: 'omni', range: 10 },
    { input: [8192, 1.3, -1, 0, -0.196116, 0.980581, 0.85, 0.35], kind: 'spot', range: 10 },
    { input: [0.2, -1, 0], kind: 'directional', range: Infinity },
];

async function load() {
    return Object.assign({}, ...await Promise.all([
        import(source + '../../cache/surface/geometry-surface-cache.mjs'),
        import(source + '../../cache/codec/cache-blocks.mjs'),
        import(source + '../../geometry/triangle-proxy.mjs'),
        import(source + '../../transport/geometry-guide.mjs'),
    ]));
}

test('occlusion can use a checked geometry prefix without sending or decoding the transport section', async () => {
    const { buildTriangleProxy, createGeometrySurfaceCache, encodeGeometrySurfaceCache, decodeGeometrySurfaceCache,
        compressGeometrySurfaceCachePayload, decompressGeometrySurfaceCachePayload } = await load();
    const snapshot = room();
    const seed = createGeometrySurfaceCache(snapshot);
    buildTriangleProxy(snapshot, { surfaceCache: seed });
    const records = new Uint8Array(256 * 3 * seed.recordBytes);
    const view = new DataView(records.buffer);
    for (let i = 0; i < 256 * 3; ++i) view.setUint16(i * seed.recordBytes, Math.floor(i / 3), true);
    for (let i = 0; i < 128; ++i) seed.rememberProbe([8192, 1, i / 128], 256, 3, records);
    const file = encodeGeometrySurfaceCache(seed);
    const header = new DataView(file);
    assert.equal(header.getUint32(4, true), 5);
    const size = header.getUint32(20, true);
    assert.ok(size < file.byteLength);
    const prefix = file.slice(0, size);
    const read = bytes => decodeGeometrySurfaceCache(bytes, snapshot, { occlusionOnly: true });
    assert.deepEqual(read(prefix).hierarchy, seed.hierarchy);
    assert.equal(read(prefix).entries.size, 0);
    assert.equal(decodeGeometrySurfaceCache(prefix, snapshot), null);
    assert.equal(read(file.slice(0, size - 1)), null);
    assert.equal(decodeGeometrySurfaceCache(file, snapshot).entries.size, 128);
    const raw = decompressGeometrySurfaceCachePayload(file, 84, 32 * 1024 * 1024);
    const legacy = compressGeometrySurfaceCachePayload(raw);
    for (const bytes of [raw, legacy]) {
        assert.deepEqual(read(bytes).hierarchy, seed.hierarchy);
        assert.equal(decodeGeometrySurfaceCache(bytes, snapshot).entries.size, 128);
    }
    for (const field of [8, 12, 16, 20]) {
        const broken = prefix.slice(0);
        new DataView(broken).setUint32(field, 0xffffffff, true);
        assert.equal(read(broken), null);
    }
    const damaged = file.slice(0);
    new Uint8Array(damaged)[damaged.byteLength - 1] ^= 0x80;
    assert.deepEqual(read(damaged).hierarchy, seed.hierarchy);
    assert.equal(decodeGeometrySurfaceCache(damaged, snapshot), null);
});

test('surface cache reuses the BVH and Float64 paths for each receiver layout and quality', async () => {
    const { buildTriangleProxy, createProbeGeometryGuideFromProxy, finishGeometryWork,
        createGeometrySurfaceCache, encodeGeometrySurfaceCache, decodeGeometrySurfaceCache,
        decompressGeometrySurfaceCachePayload } = await load();
    const snapshot = room();

    function prepare(proxy) {
        let surfaceRays = 0;
        const wrapped = { ...proxy, firstSurfaceHit: (...args) => { ++surfaceRays; return proxy.firstSurfaceHit(...args); } };
        const guide = createProbeGeometryGuideFromProxy(wrapped, probes, { maximumBounces: 2, spotRays: 32 });
        const receiver = finishGeometryWork(guide.createReceiverGuideSteps(boxes));
        const sites = new Map([96, 32].map(quality => [quality, guide.planarGuide.prepare(planar, quality)]));
        return { grade: () => surfaceRays, guide, receiver, sites };
    }

    function evaluate(prepared) {
        const { guide, receiver } = prepared;
        const evaluateLamps = target => lamps.map(({ input, kind, range }) => target.evaluate(input, kind, range));
        const normal = evaluateLamps(guide);
        const box = evaluateLamps(receiver);
        const planes = [96, 32].map(quality => {
            guide.planarGuide.prepare(planar, quality);
            return evaluateLamps(guide.planarGuide);
        });
        return { normal, box, planes };
    }

    const noCache = buildTriangleProxy(snapshot);
    const cold = prepare(noCache);
    assert.ok(cold.grade() > 0);
    const empty = createGeometrySurfaceCache(snapshot);
    prepare(buildTriangleProxy(snapshot, { surfaceCache: empty }));
    const bytes = encodeGeometrySurfaceCache(empty);
    assert.ok(bytes.byteLength < empty.statistics.pathBytes * 3);
    assert.equal(new DataView(bytes).getUint32(4, true), 4);
    const raw = decompressGeometrySurfaceCachePayload(bytes, 84, 32 * 1024 * 1024);
    assert.equal(new DataView(raw).getUint32(4, true), 3);
    // Both serialized versions must preserve identical raw path records.
    const legacy = decodeGeometrySurfaceCache(raw, snapshot);
    const decoded = decodeGeometrySurfaceCache(bytes, structuredClone(snapshot));
    assert.deepEqual(decoded.entries, legacy.entries);
    const warmed = buildTriangleProxy(snapshot, { surfaceCache: decoded });
    assert.deepEqual(warmed.packReceiverOccluders(), noCache.packReceiverOccluders());
    assert.deepEqual(warmed.patches, noCache.patches);
    const cached = prepare(warmed);
    assert.equal(cached.grade(), 0);
    assert.equal(cached.sites.get(96).cachedSites, planar.length);
    assert.equal(cached.sites.get(32).cachedSites, planar.length);
    assert.deepEqual(decoded.statistics, {
        bvhHits: 1, probeHits: 4, planarHits: 4, entryCount: 8, pathBytes: empty.statistics.pathBytes,
    });
    const outputs = evaluate(cold);
    assert.ok(outputs.normal[0].some(value => value > 0));
    assert.deepEqual(evaluate(cached), outputs);

    // Replace the upward first ray's ceiling hit with a floor triangle.
    // An unrealizable cached step must run the full original ray query.
    const unusable = decoded.findProbe(probes[0], 96, 2);
    const encoded = new DataView(unusable.buffer, unusable.byteOffset, unusable.byteLength);
    assert.equal(encoded.getUint16(0, true), 0);
    assert.notEqual(encoded.getUint16(2, true), 0);
    encoded.setUint16(2, 0, true);
    const recovered = prepare(warmed);
    assert.ok(recovered.grade() > 0);
    assert.deepEqual(evaluate(recovered), outputs);
});

test('surface cache compression roundtrips multiple blocks and rejects invalid framing', async () => {
    const { compressGeometrySurfaceCachePayload, decompressGeometrySurfaceCachePayload } = await load();
    const raw = new ArrayBuffer(560077);
    const input = new Uint8Array(raw);
    let random = 0x9e3779b9;
    for (let i = 0; i < input.length; ++i) {
        random ^= random << 13;
        random ^= random >>> 17;
        random ^= random << 5;
        // The middle block is incompressible and should remain verbatim.
        input[i] = i < 262144 || i >= 524288 ? i & 127 : random & 255;
    }
    const packed = compressGeometrySurfaceCachePayload(raw);
    assert.ok(packed.byteLength < raw.byteLength * 0.75);
    const framing = new DataView(packed);
    assert.equal(framing.getUint32(16 + framing.getUint32(12, true), true), 262144);
    assert.deepEqual(decompressGeometrySurfaceCachePayload(packed, 84, raw.byteLength), raw);
    assert.equal(decompressGeometrySurfaceCachePayload(packed, 84, raw.byteLength - 1), null);
    assert.equal(decompressGeometrySurfaceCachePayload(packed.slice(0, -1), 84, raw.byteLength), null);
    const corrupt = packed.slice(0);
    new DataView(corrupt).setUint32(12, 0, true);
    assert.equal(decompressGeometrySurfaceCachePayload(corrupt, 84, raw.byteLength), null);
});

test('surface cache matches scene bytes, rejects corrupt or unsafe data, and falls back within budget', async () => {
    const { buildTriangleProxy, createProbeGeometryGuideFromProxy,
        createGeometrySurfaceCache, encodeGeometrySurfaceCache, decodeGeometrySurfaceCache } = await load();
    const snapshot = room();
    const cache = createGeometrySurfaceCache(snapshot);
    const proxy = buildTriangleProxy(snapshot, { surfaceCache: cache });
    createProbeGeometryGuideFromProxy(proxy, probes);
    const bytes = encodeGeometrySurfaceCache(cache);
    const geometryEdits = [
        scene => { scene.positions[0] += 0.5; },
        scene => { scene.twoSided[0] = 0; },
        scene => { delete scene.twoSided; },
        scene => { scene.lightDomain.max[0] += 1; },
    ];
    for (const edit of geometryEdits) {
        const changed = structuredClone(snapshot);
        edit(changed);
        assert.equal(decodeGeometrySurfaceCache(bytes, changed), null);
        assert.equal(decodeGeometrySurfaceCache(bytes, changed, { occlusionOnly: true }), null);
        assert.equal(buildTriangleProxy(changed, { surfaceCache: cache }).surfaceCache, undefined);
    }
    const recolored = { ...snapshot, albedos: new Float32Array(snapshot.albedos.length) };
    assert.equal(decodeGeometrySurfaceCache(bytes, recolored), null);
    const occlusion = decodeGeometrySurfaceCache(bytes, recolored, { occlusionOnly: true });
    const occlusionProxy = buildTriangleProxy(recolored, { surfaceCache: occlusion, occlusionOnly: true });
    assert.equal(occlusion.statistics.bvhHits, 1);
    assert.equal(occlusion.statistics.entryCount, 0);
    assert.deepEqual(occlusionProxy.packReceiverOccluders(), proxy.packReceiverOccluders());
    const bad = bytes.slice(0);
    new Uint8Array(bad)[bad.byteLength - 7] ^= 0x80;
    assert.equal(decodeGeometrySurfaceCache(bad, snapshot), null);
    assert.equal(decodeGeometrySurfaceCache(bad, snapshot, { occlusionOnly: true }), null);
    assert.equal(decodeGeometrySurfaceCache(bytes.slice(0, -1), snapshot), null);
    assert.equal(encodeGeometrySurfaceCache(cache, 128), null);
    const thin = decodeGeometrySurfaceCache(encodeGeometrySurfaceCache(cache, 2048), snapshot);
    assert.ok(thin.statistics.entryCount < cache.statistics.entryCount);
    const untrusted = decodeGeometrySurfaceCache(bytes, snapshot);
    untrusted.hierarchy.links[2] = 0;
    const rebuilt = buildTriangleProxy(snapshot, { surfaceCache: untrusted });
    assert.equal(untrusted.statistics.bvhHits, 0);
    assert.equal(untrusted.statistics.entryCount, 0);
    assert.deepEqual(rebuilt.packReceiverOccluders(), proxy.packReceiverOccluders());
    assert.deepEqual(rebuilt.patches, proxy.patches);
    snapshot.positions[0] += 0.5;
    assert.equal(buildTriangleProxy(snapshot, { surfaceCache: cache }).surfaceCache, undefined);
});

test('an unchanged scene adds exact new sites without rebuilding already cached sites', async () => {
    const { buildTriangleProxy, createProbeGeometryGuideFromProxy, createReceiverGeometryFromProxy,
        createGeometrySurfaceCache, encodeGeometrySurfaceCache, decodeGeometrySurfaceCache } = await load();
    const snapshot = room();
    const seed = createGeometrySurfaceCache(snapshot);
    const sourceProxy = buildTriangleProxy(snapshot, { surfaceCache: seed });
    createProbeGeometryGuideFromProxy(sourceProxy, probes.slice(0, 1), { maximumBounces: 2 });
    createReceiverGeometryFromProxy(sourceProxy).planarGuide.prepare(planar.slice(0, 1), 96);
    const next = decodeGeometrySurfaceCache(encodeGeometrySurfaceCache(seed), snapshot);
    const target = buildTriangleProxy(snapshot, { surfaceCache: next });
    createProbeGeometryGuideFromProxy(target, probes, { maximumBounces: 2 });
    const guide = createReceiverGeometryFromProxy(target).planarGuide;
    assert.equal(guide.prepare(planar, 96).cachedSites, 1);
    assert.equal(guide.prepare(planar, 32).cachedSites, 0);
    assert.equal(next.statistics.bvhHits, 1);
    assert.equal(next.statistics.probeHits, 1);
    assert.equal(next.statistics.planarHits, 1);
    assert.equal(next.statistics.entryCount, 6);
    createProbeGeometryGuideFromProxy(target, probes, { maximumBounces: 3 });
    assert.equal(next.statistics.probeHits, 1);

    const saved = decodeGeometrySurfaceCache(encodeGeometrySurfaceCache(next), snapshot);
    const reloaded = buildTriangleProxy(snapshot, { surfaceCache: saved });
    const receiver = createReceiverGeometryFromProxy(reloaded).planarGuide;
    assert.equal(receiver.prepare(planar, 96).cachedSites, 2);
    assert.equal(receiver.prepare(planar, 32).cachedSites, 2);
    const moved = [planar[0].slice(), planar[1].slice()];
    moved[0][0] += 1e-10;
    moved[1][5] -= 1e-10;
    const newGuide = createReceiverGeometryFromProxy(reloaded).planarGuide;
    assert.equal(newGuide.prepare(moved, 96).cachedSites, 0);

    // Drop a removed site, old quality and alternate bounce budgets before rebaking.
    const previousPathBytes = saved.statistics.pathBytes;
    saved.retainLayout(probes.slice(0, 1), { boxes: [], coarse: [], fine: moved.slice(1) }, 96);
    assert.equal(saved.statistics.entryCount, 2);
    assert.ok(saved.statistics.pathBytes < previousPathBytes);
    assert.ok(saved.findProbe(probes[0], 96, 3));
    assert.ok(saved.findPlanar(moved[1], 96));
    assert.equal(saved.findProbe(probes[1], 96, 3), undefined);
    assert.equal(saved.findPlanar(planar[1], 32), undefined);
});

test('one to four diffuse bounces survive serialization and only reuse compatible paths', async () => {
    const { buildTriangleProxy, createProbeGeometryGuideFromProxy, finishGeometryWork, trainingProbePaths,
        createGeometrySurfaceCache, encodeGeometrySurfaceCache, decodeGeometrySurfaceCache } = await load();
    const snapshot = room();
    const cache = createGeometrySurfaceCache(snapshot);
    const proxy = buildTriangleProxy(snapshot, { surfaceCache: cache });
    let last = 0;
    for (const maximumBounces of [1, 2, 3, 4]) {
        const guide = createProbeGeometryGuideFromProxy(proxy, probes, { maximumBounces });
        const receiver = finishGeometryWork(guide.createReceiverGuideSteps(boxes));
        assert.equal(guide.statistics.maximumBounces, maximumBounces);
        assert.equal(receiver.statistics.maximumBounces, maximumBounces);
        const firstBand = guide.evaluate(lamps[0].input, 'omni')[0];
        assert.ok(firstBand > last, 'additional paths in a closed diffuse room should contribute light');
        last = firstBand;
        guide.planarGuide.prepare(planar, 32);
        const { paths, stride } = trainingProbePaths(proxy, probes, maximumBounces).next().value;
        let highestBounce = 0;
        for (let i = 10; i < paths.length; i += stride) highestBounce = Math.max(highestBounce, 1 + paths[i]);
        assert.equal(highestBounce, maximumBounces);
    }
    const restored = decodeGeometrySurfaceCache(encodeGeometrySurfaceCache(cache), snapshot);
    for (const n of [1, 2, 3, 4]) assert.ok(restored.findProbe(probes[0], 96, n));
    for (const n of [1, 2]) assert.ok(restored.findPlanar(planar[0], 32, n));
    restored.retainLayout(probes, { boxes, coarse: planar, fine: [] }, 96, 1);
    assert.ok(restored.findProbe(probes[0], 96, 1));
    assert.ok(restored.findPlanar(planar[0], 32, 1));
    assert.equal(restored.findPlanar(planar[0], 32, 2), undefined);
    assert.equal(restored.findProbe(probes[0], 96, 3), undefined);
    for (const n of [0, 5, 1.5, Infinity]) {
        assert.throws(() => createProbeGeometryGuideFromProxy(proxy, probes, { maximumBounces: n }), RangeError);
    }
});
