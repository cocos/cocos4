const assert = require('node:assert/strict');
const test = require('node:test');

test('surface cache retains ray IDs across match-window and block boundaries', async () => {
    const { compressGeometrySurfaceCachePayload, decompressGeometrySurfaceCachePayload } =
        await import('../../cocos/gi/light-probe/neural/geometry-surface-cache-compression.mjs');
    const raw = new ArrayBuffer(300 * 1024 + 8);
    const view = new DataView(raw);
    // Alternate irregular triangle hits with four repeating sets of hit IDs.
    // The shuffled lanes share short prefixes but often differ after four bytes.
    let seed = 0x9e3779b9;
    for (let i = 0; i < raw.byteLength / 4; ++i) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        const ray = i % 96;
        const triangle = ray % 8 < 4 ? seed & 0x3ff : i % 384;
        view.setUint16(4 * i, ray, true);
        view.setUint16(4 * i + 2, triangle, true);
    }
    const packed = compressGeometrySurfaceCachePayload(raw);
    // A single-candidate search takes 107325 bytes on this fixture.
    assert.ok(packed.byteLength < raw.byteLength / 3);
    assert.deepEqual(compressGeometrySurfaceCachePayload(raw), packed);
    assert.deepEqual(decompressGeometrySurfaceCachePayload(packed, 84, raw.byteLength), raw);
});
