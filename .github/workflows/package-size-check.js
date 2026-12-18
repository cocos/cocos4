const fs = require('fs-extra');
const ps = require('node:path');
const { buildEngine, StatsQuery } = require('@cocos/ccbuild');
const presets = require('./package-size-presets');
const { loadChecks, checkArtifacts, checkRejectedBuilds, resolvePresets } = require('./package-checks');

const args = process.argv.slice(2);
if (!args[0]) {
    console.error('Please specify the engine root path');
    process.exit(1);
}

const engineRoot = ps.resolve(args[0]);
const outputRoot = args[1] ? ps.resolve(args[1]) : engineRoot;

async function buildEngineForFeatures(options, checks) {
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
    await checkArtifacts(outDir, ccbuildOptions, checks);
}

async function main () {
    const statsQuery = await StatsQuery.create(engineRoot);
    const available = statsQuery.getFeatures();
    const builds = resolvePresets(presets, available, engineRoot);
    const checks = loadChecks(ps.resolve(__dirname, '../../tests/package-checks'));
    await checkRejectedBuilds(engineRoot, available, checks, buildEngine);
    for (const preset of builds) {
        await buildEngineForFeatures({
            ...preset,
            outDir: ps.join(outputRoot, `build-cc-out-${preset.name}`),
        }, checks);
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
