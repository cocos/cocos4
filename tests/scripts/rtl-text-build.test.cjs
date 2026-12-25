// Run with node --test tests/scripts/rtl-text-build.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { buildEngine } = require('@cocos/ccbuild');

const engine = path.resolve(__dirname, '../..');
const ui = ['base', 'gfx-webgl', '2d', 'rich-text', 'ui', 'graphics', 'mask'];
const modules = ['text-characters', 'text-direction', 'text-bidi', 'text-joining', 'text-layout-rtl', 'rich-text-rtl'];

async function build(root, enabled) {
    const out = path.join(root, enabled ? 'on' : 'off');
    const result = await buildEngine({
        engine, out, platform: 'WECHAT', mode: 'BUILD', moduleFormat: 'system',
        compress: true, sourceMap: true, features: enabled ? [...ui, 'rtl-text'] : [...ui],
    });
    assert.ok(!result.hasCriticalWarns);
    const { sources } = JSON.parse(fs.readFileSync(path.join(out, 'cc.js.map'), 'utf8'));
    const code = fs.readFileSync(path.join(out, 'cc.js'), 'utf8');
    for (const name of modules) {
        assert.equal(sources.some(source => source.endsWith('/' + name + '.ts')), enabled, name);
    }
    // The public Label API stays in both bundles. Private layout state should disappear entirely.
    for (const field of ['tokenRuns', 'drawnFromEnd', 'needsShaping']) {
        assert.equal(code.includes(field), enabled, field);
    }
    return { bytes: Buffer.byteLength(code), gzip: gzipSync(code).length };
}

test('rtl-text removes the bidi modules and shared layout state from a release build', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-rtl-build-'));
    try {
        const off = await build(root, false);
        const on = await build(root, true);
        t.diagnostic(JSON.stringify({ off, on }));
        assert.ok(off.bytes < on.bytes && off.gzip < on.gzip);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
