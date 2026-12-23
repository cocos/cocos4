// Run from the engine root with node --max-old-space-size=4096 tests/package-checks/box2d.cjs
// Pass e.g. WECHAT or IOS to check just one target. No Creator installation is needed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildEngine, StatsQuery } = require('@cocos/ccbuild');

const engine = process.cwd();
const v3 = 'physics-2d-box2d-v3';
const legacyDefault = 'physics-2d-legacy-default';
const builtin = 'physics-2d-builtin';
const js = 'physics-2d-box2d';
const wasm = 'physics-2d-box2d-wasm';
const jsb = 'physics-2d-box2d-jsb';

function inspect (out, features, native) {
    // Includes dynamically imported chunks, including WeChat's subpackage entry.
    const files = fs.readdirSync(out, { recursive: true }).map(name => name.replace(/\\/g, '/'));
    const code = files.filter(name => name.endsWith('.js')).map(name => fs.readFileSync(path.join(out, name), 'utf8')).join('\n');
    const hasV3 = features.includes(v3) && !features.includes(legacyDefault);
    const check = (marker, enabled) => assert.equal(code.includes(marker), enabled, out + ': ' + marker);
    const asset = (pattern, enabled) => assert.equal(files.some(name => pattern.test(name)), enabled, out + ': ' + pattern);

    assert.ok(code.length, out + ': no engine bundle');
    check('b2BroadPhase', features.includes(js));
    check('b2jsb', features.includes(jsb));
    asset(/^assets\/box2d\.release\.wasm(?:-[^/]+)?\.wasm(?:\.br)?$/, features.includes(wasm));
    asset(/^assets\/box2d-v3(?:-[^/]+)?\.wasm(?:\.br)?$/, hasV3 && !native);
    check('b2v3_alloc', hasV3 && !native);
    check('b2v3jsb', hasV3 && native);
    // Shared framework code can leak into legacy builds even if no v3 binary was emitted.
    for (const marker of [
        'Box2D3', 'EPhysicsMaterialCombine2D', '_box2dV3',
        'cc.Box2D3BodyOptions', 'cc.Box2D3ColliderOptions', 'cc.Box2D3JointOptions',
        'loadWasmModuleBox2DV3', 'Physics2DEventType', 'b2v3_worldCreate', 'contactTuning', 'cc.CapsuleCollider2D',
        'ECapsuleDirection2D', 'joint-break', 'setBreakThresholds', 'onHitEventsChanged', 'b2v3_bodySetTranslationLocks',
    ]) check(marker, hasV3);
}

function getFeatures (query, backend) {
    if (backend === 'all') {
        return query.getFeatures().filter(name => !['vendor-google', 'xr', 'spine-4.2'].includes(name));
    }
    const common = ['base', 'gfx-webgl2', '2d', 'graphics', 'ui', 'legacy-pipeline', 'physics-2d-framework'];
    if (backend !== js) return [...common, backend];

    // Simulate a pre-v3 project filtering out the other known 2D backends.
    const physics = query.getFeatures().filter(name => name.startsWith('physics-2d-')
        && !['physics-2d-framework', builtin, wasm, jsb].includes(name));
    return [...common, ...physics];
}

async function run () {
    const targets = {
        HTML5: [v3, builtin, js, wasm],
        WECHAT: [v3, wasm, 'all'],
        BYTEDANCE: [v3],
        ANDROID: [v3, jsb],
        IOS: [v3, jsb],
    };
    const platforms = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(targets);
    const query = await StatsQuery.create(engine);
    const output = fs.mkdtempSync(path.join(os.tmpdir(), 'box2d-packages-'));
    try {
        for (const [platform, features, nativeCodeBundleMode, error] of [
            ['HTML5', [v3], 'asmjs', /Box2D v3 requires WebAssembly/],
            ['HTML5', [js, v3], 'wasm', /Select Box2D v3 alone/],
            ['HTML5', [builtin, js, wasm, v3], 'wasm', /Select Box2D v3 alone/],
            ['ALIPAY', [v3], 'wasm', /Box2D v3 is not supported on ALIPAY/],
        ]) {
            await assert.rejects(buildEngine({
                engine, out: path.join(output, 'invalid'), mode: 'BUILD', platform, features, nativeCodeBundleMode,
            }), error);
        }
        for (const platform of platforms) {
            assert.ok(Object.hasOwn(targets, platform), 'Unknown platform ' + platform);
            for (const backend of targets[platform]) {
                const features = getFeatures(query, backend);
                const out = path.join(output, platform + '-' + backend);
                const subpackage = platform === 'WECHAT' && backend === v3;
                await buildEngine({
                    engine, out, platform, mode: 'BUILD', features, compress: true, inlineEnum: true, moduleFormat: 'system',
                    assetURLFormat: 'runtime-resolved', nativeCodeBundleMode: 'wasm',
                    flags: { WASM_SUBPACKAGE: subpackage },
                    wasmCompressionMode: subpackage ? 'brotli' : undefined,
                });
                inspect(out, features, platform === 'ANDROID' || platform === 'IOS');
                console.log('PASS', platform, backend);
            }
        }
    } finally {
        fs.rmSync(output, { recursive: true, force: true });
    }
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
