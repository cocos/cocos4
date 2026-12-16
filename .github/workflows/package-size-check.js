const assert = require('node:assert/strict');
const fs = require('fs-extra');
const ps = require('path');
const { buildEngine, StatsQuery } = require('@cocos/ccbuild');

const args = process.argv.slice(2);
if (args.length == 0) {
    console.error('Please specify the engine root path');
    process.exit(1);
}

const engineRoot = args[0];
console.log(`Engine root: ${engineRoot}`);

const features2DCommon = [
    "2d",
    "affine-transform",
    "animation",
    "audio",
    "base",
    "dragon-bones",
    "gfx-webgl",
    "gfx-webgl2",
    "graphics",
    "intersection-2d",
    "mask",
    "particle-2d",
    "physics-2d-framework",
    "physics-2d-builtin",
    "physics-2d-box2d",
    "physics-2d-box2d-wasm",
    "profiler",
    "rich-text",
    "spine", // Old version uses 'spine' feature
    "spine-3.8", // New version uses 'spine-xxx' feature
    "tiled-map",
    "tween",
    "ui",
    "ui-skew",
    "video",
    "webview",
];

const features2DEmptyLegacyPipeline = [
    "2d",
    "audio",
    "base",
    "gfx-webgl2",
    "legacy-pipeline",
];

const features2DLegacyPipeline = [...features2DCommon, "legacy-pipeline"];
const features2DNewPipeline = [...features2DCommon, "custom-pipeline", "custom-pipeline-builtin-scripts"];

console.log(`2d features: [ ${features2DLegacyPipeline.join(', ')} ]`);

async function buildEngineForFeatures(options) {
    console.log(`>>> ==============================================================`);
    console.log(`>>> ============== features: ${options.features.join(', ')}`);
    console.log(`>>> ============== outDir: ${options.outDir}`);
    const outDir = options.outDir;
    const ccbuildOptions = {
        engine: engineRoot,
        out: outDir,
        platform: options.platform,
        moduleFormat: "system",
        compress: true,
        split: false,
        nativeCodeBundleMode: options.nativeCodeBundleMode,
        assetURLFormat: "runtime-resolved",
        noDeprecatedFeatures: options.noDeprecatedFeatures,
        sourceMap: false,
        features: options.features,
        loose: true,
        mode: "BUILD",
        flags: {
            DEBUG: false,
            NET_MODE: 0,
            SERVER_MODE: false
        },
        wasmCompressionMode: options.wasmCompressionMode,
        inlineEnum: true,
        mangleProperties: {
            mangleList: [
                'UITransform._sortSiblings',
                'UITransform._cleanChangeMap',
                'Node._findComponents',
                'Node._findChildComponent',
                'Node._findChildComponents',
                'Node.idGenerator',
                'Node._stacks',
                'Node._stackId',
                'Node._setScene',
                'EffectAsset._layoutValid',
                'EffectAsset._effects',
                'ReflectionProbe.DEFAULT_CUBE_SIZE',
                'ReflectionProbe.DEFAULT_PLANER_SIZE',
                'WebGLDeviceManager.setInstance',
                'WebGL2DeviceManager.setInstance',
                'CanvasPool',
            ],
            dontMangleList: [
                'Component',
            ],
        },
    };

    await fs.ensureDir(outDir);
    await fs.emptyDir(outDir);

    await buildEngine(ccbuildOptions);
}

async function assertBox2DAssets(outDir, expectV3) {
    const assets = await fs.readdir(ps.join(outDir, 'assets'));
    assert.ok(assets.some((name) => /^box2d\.release\.wasm-.*\.wasm$/.test(name)), `${outDir} must include Box2D v2 WASM`);
    assert.equal(assets.some((name) => /^box2d-v3-.*\.wasm$/.test(name)), expectV3, `${outDir} has the wrong Box2D v3 WASM content`);

    const files = await fs.readdir(outDir);
    const chunks = await Promise.all(files.filter((file) => file.endsWith('.js')).map((file) => fs.readFile(ps.join(outDir, file), 'utf8')));
    assert.equal(chunks.some((chunk) => chunk.includes('b2v3_worldCreate')), expectV3, `${outDir} has the wrong Box2D v3 backend code`);
    // Shared framework code can leak into legacy builds even when the v3 WASM is absent.
    assert.equal(chunks.some((chunk) => chunk.includes('contactTuning')), expectV3, `${outDir} has the wrong Box2D v3 solver options`);
    const v3Components = [
        'cc.CapsuleCollider2D', 'ECapsuleDirection2D', 'joint-break', 'setBreakThresholds', 'onHitEventsChanged', 'setTranslationLocks',
    ];
    for (const marker of v3Components) {
        assert.equal(chunks.some((chunk) => chunk.includes(marker)), expectV3, `${outDir} has the wrong Box2D v3 component code (${marker})`);
    }
}

(async () => {
    const statsQuery = await StatsQuery.create(engineRoot);

    const excludeFeatures = [
        'vendor-google',
        'xr',
        'spine-3.8',
        'spine-4.2',
    ];
    
    const allFeatures = statsQuery.getFeatures().filter(feature => !excludeFeatures.includes(feature));
    const box2dV3 = 'physics-2d-box2d-v3';
    const hasBox2dV3 = allFeatures.includes(box2dV3);
    console.log(`all features: [ ${allFeatures.join(', ')} ]`);
    const allFeaturesForWeChat = [...allFeatures, 'spine-3.8'];
    let allFeaturesForWeb = [...allFeatures, 'spine-4.2'];

    if (!fs.pathExistsSync(ps.join(engineRoot, 'cocos', 'spine', 'lib', 'spine-version-4.2.ts'))) {
        console.log(`Doesn't found spine-version-4.2.ts`);
        allFeaturesForWeb = allFeaturesForWeChat;
    } else {
        console.log(`Found spine-version-4.2.ts`);
    }

    const wechatOut = ps.join(engineRoot, 'build-cc-out-all');
    const webOut = ps.join(engineRoot, 'build-cc-out-all-web');
    if (hasBox2dV3) {
        await assert.rejects(buildEngine({
            engine: engineRoot,
            out: ps.join(webOut, 'box2d-v3-asmjs'),
            mode: 'BUILD',
            platform: 'HTML5',
            moduleFormat: 'system',
            features: [box2dV3],
            nativeCodeBundleMode: 'asmjs',
        }), /Box2D v3 requires WebAssembly\. Set the native code bundle mode to wasm or both\./);
    }

    await buildEngineForFeatures({
        features: allFeaturesForWeChat,
        outDir: wechatOut,
        noDeprecatedFeatures: false,
        platform: "WECHAT",
        nativeCodeBundleMode: "wasm",
        // wasmCompressionMode: 'brotli',
    });
    await assertBox2DAssets(wechatOut, false);

    await buildEngineForFeatures({
        features: allFeaturesForWeb,
        outDir: webOut,
        noDeprecatedFeatures: false,
        platform: "HTML5",
    });
    await assertBox2DAssets(webOut, hasBox2dV3);

    await buildEngineForFeatures({
        features: features2DLegacyPipeline,
        outDir: ps.join(engineRoot, 'build-cc-out-2d-legacy-pipline'),
        noDeprecatedFeatures: true,
        platform: "WECHAT",
        nativeCodeBundleMode: "wasm",
        // wasmCompressionMode: 'brotli',
    });
    await assertBox2DAssets(ps.join(engineRoot, 'build-cc-out-2d-legacy-pipline'), false);

    await buildEngineForFeatures({
        features: features2DNewPipeline,
        outDir: ps.join(engineRoot, 'build-cc-out-2d-new-pipline'),
        noDeprecatedFeatures: true,
        platform: "WECHAT",
        nativeCodeBundleMode: "wasm",
        // wasmCompressionMode: 'brotli',
    });
    await assertBox2DAssets(ps.join(engineRoot, 'build-cc-out-2d-new-pipline'), false);
    
    await buildEngineForFeatures({
        features: features2DEmptyLegacyPipeline,
        outDir: ps.join(engineRoot, 'build-cc-out-2d-empty-legacy-pipline'),
        noDeprecatedFeatures: true,
        platform: "WECHAT",
        nativeCodeBundleMode: "wasm",
        // wasmCompressionMode: 'brotli',
    });
})();
