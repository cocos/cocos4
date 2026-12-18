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
