const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const gi = path.resolve(__dirname, '../../cocos/gi');

test('geometric transport and the static cache can run without a neural solver', () => {
    const seen = new Set();
    function visit(file) {
        if (seen.has(file)) return;
        seen.add(file);
        const relative = path.relative(gi, file);
        assert.doesNotMatch(relative, /light-probe[\\/]neural[\\/]/);
        const contents = fs.readFileSync(file, 'utf8');
        for (const [, dependency] of contents.matchAll(/\bfrom\s+['"](\.[^'"]+\.mjs)['"]/g)) {
            const target = path.resolve(path.dirname(file), dependency);
            if (/^(geometry|transport)[\\/]/.test(relative)) {
                assert.doesNotMatch(path.relative(gi, target), /^cache[\\/]/);
            }
            visit(target);
        }
    }
    for (const entry of ['transport/geometry-guide', 'cache/surface/geometry-surface-cache',
        'light-probe/solvers/hybrid-policy', 'light-probe/placement/adaptive']) {
        visit(path.join(gi, entry + '.mjs'));
    }
    assert.ok(seen.has(path.join(gi, 'geometry/static-triangle-bvh.mjs')));
});

test('shared unit SH preserves the original real basis, RGB order and diffuse convolution', async () => {
    const { evaluateSHBasis, radianceToIrradianceSH } = await import('../../cocos/gi/math/irradiance.mjs');
    for (let i = 0; i < 128; ++i) {
        const a = i * 2.399963229728653;
        const z = 2 * i / 127 - 1;
        const radius = Math.sqrt(1 - z * z);
        const x = radius * Math.cos(a);
        const y = radius * Math.sin(a);
        const original = [
            0.282095, 0.488603 * y, 0.488603 * z, 0.488603 * x, 1.09255 * y * x, 1.09255 * y * z,
            0.946175 * (z * z - 1 / 3), 1.09255 * z * x, 0.546274 * (x * x - y * y),
        ];
        assert.deepEqual(evaluateSHBasis([x, y, z]), original);
        const rgb = Float32Array.from(original.flatMap(v => [v, 2 * v, 3 * v]));
        const expected = rgb.map((v, k) => v * (k < 3 ? Math.PI : k < 12 ? 2 * Math.PI / 3 : Math.PI / 4));
        assert.deepEqual(radianceToIrradianceSH(rgb), expected);
    }
});
