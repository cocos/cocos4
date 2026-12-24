// Exercise the actual ccbuild feature graph. No patched checkout, plugin or generated components.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { gzipSync } = require('node:zlib');
const { buildEngine } = require('@cocos/ccbuild');

const engine = path.resolve(__dirname, '../..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-rtl-'));
const profiles = { off: [], label: ['rtl-label'], full: ['rtl-rich-text'] };
// Keep ordinary RichText in the baseline to isolate just the RTL cost.
const features = [
    '2d', 'affine-transform', 'animation', 'audio', 'base', 'custom-pipeline',
    'gfx-webgl', 'gfx-webgl2', 'graphics', 'intersection-2d', 'mask', 'particle-2d',
    'profiler', 'rich-text', 'tiled-map', 'tween', 'ui', 'video', 'webview', 'custom-pipeline-builtin-scripts',
];

function verifyWebGL (out, profile) {
    const chrome = process.env.CHROME || (process.platform === 'darwin'
        ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
    const html = path.join(out, 'index.html');
    fs.copyFileSync(path.join(engine, 'tests/ui/rtl/webgl.html'), html);
    const dom = execFileSync(chrome, [
        '--headless', '--enable-unsafe-swiftshader', '--no-first-run', '--disable-background-networking',
        '--user-data-dir=' + path.join(root, 'chrome'), '--dump-dom', pathToFileURL(html).href + '?' + profile,
    ], { encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'] });
    const status = /<pre id="result">([^<]*)/.exec(dom)?.[1];
    assert.equal(status, 'passed', profile + ' WebGL: ' + status);
}

async function run () {
    execFileSync(process.execPath, [path.join(__dirname, 'classes.cjs'), '--check']);
    const rows = {};
    for (const [profile, extra] of Object.entries(profiles)) {
        const out = path.join(root, profile);
        const result = await buildEngine({
            engine, out, platform: 'HTML5', mode: 'BUILD', moduleFormat: 'system', split: false,
            compress: true, loose: true, nativeCodeBundleMode: 'both', assetURLFormat: 'runtime-resolved',
            noDeprecatedFeatures: false, sourceMap: false, inlineEnum: true, mangleProperties: false,
            features: features.concat(extra), flags: { DEBUG: false, LOAD_BULLET_MANUALLY: false, WEBGPU: false },
        });
        assert.ok(!result.hasCriticalWarns, 'critical build warnings in ' + profile);
        const code = fs.readFileSync(path.join(out, 'cc.js'));
        assert.equal(code.includes('LR_M'), profile === 'label', 'plain classifier in ' + profile);
        assert.equal(code.includes('LR_AENMTCS'), profile === 'full', 'rich classifier in ' + profile);
        assert.equal(code.includes('RTL Text requires'), profile !== 'off', 'bitmap code in ' + profile);
        for (const field of ['_rtlLabel', '_rtlFontColor', '_rtlMaxWidth', '_rtlBitmap']) {
            assert.equal(code.includes(field), profile === 'full', field + ' in ' + profile);
        }
        assert.ok(!code.includes('_rtlRichText'), 'paragraph retained a RichText back-reference in ' + profile);
        if (process.argv.includes('--webgl')) verifyWebGL(out, profile);
        const raw = code.length;
        const gzip = gzipSync(code).length;
        rows[profile] = { raw, gzip, delta: raw - (rows.off?.raw ?? raw), deltaGzip: gzip - (rows.off?.gzip ?? gzip) };
    }
    fs.writeFileSync(path.join(root, 'sizes.json'), JSON.stringify(rows, null, 2));
    console.table(rows);
}

console.log('Build directory', root);
run().catch((err) => { console.error(err); process.exitCode = 1; });
