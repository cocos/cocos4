'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');

test('CLI entry point builds the same scene, isolates failures and rejects the wrong engine', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini size-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const engine = path.join(dir, 'engine');
    const cli = path.join(dir, 'cli');
    const output = path.join(dir, 'measurements');
    fs.mkdirSync(engine);
    fs.mkdirSync(path.join(cli, 'dist'), { recursive: true });
    const compiler = path.join(cli, 'packages/engine-compiler/dist');
    fs.mkdirSync(compiler, { recursive: true });
    fs.writeFileSync(path.join(compiler, 'index.js'), `
        exports.compileEngine = (root, web) =>
            require('node:fs').appendFileSync(root + '/compiled', web ? 'web' : 'editor');
    `);
    fs.writeFileSync(path.join(cli, 'dist/cli.js'), `
        const fs = require('node:fs');
        const arg = flag => process.argv[process.argv.indexOf(flag) + 1];
        const engine = arg('--engine-path');
        const platform = arg('--platform');
        const project = arg('--project');
        const opts = require(arg('--build-config'));
        if (fs.realpathSync(process.cwd()) !== fs.realpathSync(project)) process.exit(2);
        if (platform === 'bytedance-mini-game') process.exit(1);
        const dir = project + '/build/' + platform;
        const write = (file, obj) => fs.writeFileSync(dir + '/' + file, JSON.stringify(obj));
        fs.mkdirSync(dir + '/src', { recursive: true });
        fs.mkdirSync(dir + '/cocos-js');
        write('game.js', 1);
        write('game.json', {});
        fs.mkdirSync(dir + '/assets/main/import', { recursive: true });
        write('assets/main/import/scene.json', 1);
        write('assets/main/config.json', { scenes: { [opts.scenes[0].url]: 0 } });
        write('src/settings.json', {
            engine: { platform }, launch: { launchScene: opts.scenes[0].url }, assets: { remoteBundles: [] },
        });
        write('cocos-js/cc.js', 1);
        write('cocos.compile.config.json', {
            platform, packages: opts.packages, startScene: opts.scenes[0].url, debug: opts.debug,
            mainBundleCompressionType: opts.mainBundleCompressionType, sourceMaps: false, buildEngineParam: {
                entry: platform === 'wechatgame' ? engine : project,
                platformType: platform === 'wechatgame' ? 'WECHAT' : 'TAOBAO_MINIGAME',
                nativeCodeBundleMode: opts.nativeCodeBundleMode,
                includeModules: require(project + '/settings/v2/packages/engine.json').modules.configs.defaultConfig.includeModules,
            },
        });
    `);
    const log = execFileSync(process.execPath, [path.join(__dirname, 'build.cjs'), engine, cli, output],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(fs.readFileSync(path.join(engine, 'compiled'), 'utf8'), 'editorweb');
    const results = JSON.parse(fs.readFileSync(path.join(output, 'sizes.json'), 'utf8'));
    assert.deepEqual(Object.keys(results), ['wechatgame']);
    assert.equal(results.wechatgame.engineBytes, 1);
    assert.match(log, /unavailable for bytedance-mini-game/);
    assert.match(log, /unavailable for taobao-mini-game/);
    const projects = fs.readdirSync(output, { withFileTypes: true }).filter(x => x.isDirectory());
    assert.equal(projects.length, 3);
    const scenes = projects.map(x => fs.readFileSync(path.join(output, x.name, 'sample/assets/scene-2d.scene'), 'utf8'));
    assert.equal(new Set(scenes).size, 1);
    assert.equal(JSON.parse(scenes[0])[0].__type__, 'cc.SceneAsset');
});
