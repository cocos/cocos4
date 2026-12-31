'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { measure } = require('./measure.cjs');
const { selectPlatform } = require('./platforms.cjs');

const sceneId = '9b480dee-15d7-447a-8876-d47a1ce92738';
const scene = 'editor/assets/default_file_content/scene/scene-2d.scene';
const modules = ['base', '2d', 'ui', 'gfx-webgl2', 'audio', 'legacy-pipeline', 'webassembly'];

function write (file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function createProject (dir, platform) {
    // Both sides use the PR's fixture, even if the PR modifies the editor template.
    const project = path.join(dir, 'sample');
    const config = path.join(dir, 'build.json');
    write(path.join(project, 'package.json'), {
        name: 'sample', type: '2d', version: '4.0.0', uuid: '88644fb2-dc51-45ed-b439-6a31b1369487',
        creator: { version: '4.0.0', dependencies: {} },
    });
    write(path.join(project, 'settings/v2/packages/project.json'), {
        __version__: '1.0.6', general: { designResolution: { width: 960, height: 640 } },
    });
    write(path.join(project, 'settings/v2/packages/engine.json'), {
        __version__: '1.0.12',
        modules: {
            globalConfigKey: 'defaultConfig',
            configs: { defaultConfig: { name: '2D', includeModules: modules, flags: {} } },
        },
    });
    const asset = path.join(project, 'assets/scene-2d.scene');
    write(asset + '.meta', { ver: '1.1.50', importer: 'scene', uuid: sceneId, imported: false, files: [], subMetas: {}, userData: {} });
    fs.copyFileSync(path.resolve(__dirname, '../../..', scene), asset);
    write(config, {
        name: 'MiniSize', outputName: platform, startScene: sceneId,
        scenes: [{ url: 'db://assets/scene-2d.scene', uuid: sceneId }],
        debug: false, sourceMaps: 'false', nativeCodeBundleMode: 'wasm', useSplashScreen: false,
        mainBundleCompressionType: 'merge_dep', packages: { [platform]: { separateEngine: false } },
        overwriteProjectSettings: { includeModules: { 'gfx-webgl2': 'on' } },
    });
    return { project, config };
}

function checkBuild (dir, { platform, type }, engine) {
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'cocos.compile.config.json'), 'utf8'));
    const params = config.buildEngineParam;
    // A successful CLI exit is insufficient if it silently used its bundled engine.
    if (!params?.entry || fs.realpathSync.native(params.entry) !== fs.realpathSync.native(engine)
        || params.platformType !== type || config.platform !== platform
        || config.startScene !== 'db://assets/scene-2d.scene' || config.debug !== false
        || config.sourceMaps !== false || params.nativeCodeBundleMode !== 'wasm'
        || config.mainBundleCompressionType !== 'merge_dep'
        || config.packages?.[platform]?.separateEngine !== false
        || !Array.isArray(params.includeModules) || params.includeModules.length !== modules.length
        || !modules.every(name => params.includeModules.includes(name))) {
        throw new Error('Unexpected engine, scene or build options for ' + platform);
    }
    return measure(dir, platform);
}

async function prepareEngine (engine, cli) {
    const { compileEngine } = require(path.join(cli, 'packages/engine-compiler/dist/index.js'));
    await compileEngine(engine);
    await compileEngine(engine, true);
}

function buildPackage (engine, cli, out, target) {
    const { platform } = target;
    const results = {};
    fs.mkdirSync(out, { recursive: true });
    console.log('Building ' + platform);
    try {
        const dir = fs.mkdtempSync(path.join(out, platform + '-'));
        const { project, config } = createProject(dir, platform);
        // Running in the engine checkout loads its Babel config and rewrites SystemJS inputs to CommonJS.
        execFileSync(process.execPath, [
            path.join(cli, 'dist/cli.js'), '--engine-path', engine, 'build',
            '--project', project, '--platform', platform, '--build-config', config,
        ], { stdio: 'inherit', cwd: project });
        results[platform] = checkBuild(path.join(project, 'build', platform), target, engine);
        console.log(platform, results[platform]);
    } catch (error) {
        console.error(error);
        console.log('::warning::Mini-game size unavailable for ' + platform);
    }
    write(path.join(out, 'sizes.json'), results);
}

if (require.main === module) {
    const [engine, cli, out] = process.argv.slice(2).map(p => path.resolve(p));
    const target = selectPlatform(process.env.MINIGAME_PLATFORM);
    // A failed compiler never reaches buildPackage to replace the previous measurement.
    fs.rmSync(path.join(out, 'sizes.json'), { force: true });
    prepareEngine(engine, cli).then(() => buildPackage(engine, cli, out, target)).catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
}
