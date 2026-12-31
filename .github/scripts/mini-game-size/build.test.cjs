'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { report, readSizes } = require('./report.cjs');

function fixture (t) {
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
        exports.compileEngine = (root, web) => {
            if (process.env.MOCK_FAILURE === (web ? 'compile-web' : 'compile-editor')) {
                throw new Error('mock compilation failed');
            }
            require('node:fs').appendFileSync(root + '/compiled', web ? 'web' : 'editor');
        };
    `);
    fs.writeFileSync(path.join(cli, 'dist/cli.js'), `
        const fs = require('node:fs');
        const arg = flag => process.argv[process.argv.indexOf(flag) + 1];
        const engine = arg('--engine-path');
        const platform = arg('--platform');
        const project = arg('--project');
        const opts = require(arg('--build-config'));
        if (fs.realpathSync(process.cwd()) !== fs.realpathSync(project)) process.exit(2);
        if (process.env.MOCK_FAILURE === 'exit') process.exit(1);
        const dir = project + '/build/' + platform;
        const write = (file, obj) => fs.writeFileSync(dir + '/' + file, JSON.stringify(obj));
        fs.mkdirSync(dir + '/src', { recursive: true });
        fs.mkdirSync(dir + '/cocos-js');
        write('game.js', 1);
        write('game.json', {});
        fs.mkdirSync(dir + '/assets/main/import/aa', { recursive: true });
        if (process.env.MOCK_FAILURE !== 'scene') write('assets/main/import/aa/aa1234567.json', 1);
        write('assets/main/import/aa/aa7654321.json', 1);
        write('assets/main/config.json', {
            scenes: { [opts.scenes[0].url]: 0 }, uuids: [opts.scenes[0].uuid], packs: { aa1234567: [0] },
        });
        write('src/settings.json', {
            engine: { platform }, launch: { launchScene: opts.scenes[0].url }, assets: { remoteBundles: [] },
        });
        write('cocos-js/cc.js', 1);
        write('cocos.compile.config.json', {
            platform, packages: opts.packages, startScene: opts.scenes[0].url, debug: opts.debug,
            mainBundleCompressionType: opts.mainBundleCompressionType, sourceMaps: false, buildEngineParam: {
                entry: process.env.MOCK_FAILURE === 'engine' ? project : engine,
                platformType: process.env.MOCK_FAILURE === 'platform' ? 'OTHER'
                    : { wechatgame: 'WECHAT', 'bytedance-mini-game': 'BYTEDANCE', 'taobao-mini-game': 'TAOBAO_MINIGAME' }[platform],
                nativeCodeBundleMode: opts.nativeCodeBundleMode,
                includeModules: require(project + '/settings/v2/packages/engine.json').modules.configs.defaultConfig.includeModules,
            },
        });
    `);
    const run = (platform, failure, out = output) => execFileSync(process.execPath, [path.join(__dirname, 'build.cjs'), engine, cli, out], {
        env: { ...process.env, MINIGAME_PLATFORM: platform, MOCK_FAILURE: failure },
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const sizes = () => JSON.parse(fs.readFileSync(path.join(output, 'sizes.json'), 'utf8'));
    return { engine, output, run, sizes };
}

test('build only the requested platform with the same scene, defaulting to WeChat', t => {
    const scenes = [];
    for (const [key, platform] of [[undefined, 'wechatgame'], ['', 'wechatgame'], ['wechat', 'wechatgame'],
        ['douyin', 'bytedance-mini-game'], ['taobao', 'taobao-mini-game']]) {
        const { engine, output, run, sizes } = fixture(t);
        run(key);
        assert.equal(fs.readFileSync(path.join(engine, 'compiled'), 'utf8'), 'editorweb');
        const results = sizes();
        assert.deepEqual(Object.keys(results), [platform]);
        assert.equal(results[platform].engineBytes, 1);
        const projects = fs.readdirSync(output, { withFileTypes: true }).filter(x => x.isDirectory());
        assert.equal(projects.length, 1);
        scenes.push(fs.readFileSync(path.join(output, projects[0].name, 'sample/assets/scene-2d.scene'), 'utf8'));
    }
    assert.equal(new Set(scenes).size, 1);
    assert.equal(JSON.parse(scenes[0])[0].__type__, 'cc.SceneAsset');
});

test('reject unknown platforms before compiling the engine', t => {
    const { engine, output, run } = fixture(t);
    for (const key of ['all', 'constructor', 'wechat,douyin', 'taobao\nextra']) {
        assert.throws(() => run(key), /MINIGAME_PLATFORM/);
    }
    assert.ok(!fs.existsSync(path.join(engine, 'compiled')));
    assert.ok(!fs.existsSync(output));
});

for (const failed of [['base'], ['head'], ['base', 'head']]) {
    test(`discard stale measurements when ${failed.join(' and ')} compilation fails on rerun`, t => {
        const { run, output } = fixture(t);
        for (const side of ['base', 'head']) {
            const dir = path.join(output, 'mini-game-size-' + side);
            fs.mkdirSync(dir, { recursive: true });
            const bytes = side === 'base' ? 1000 : 900;
            fs.writeFileSync(path.join(dir, 'sizes.json'), JSON.stringify({
                wechatgame: { mainBytes: bytes, engineBytes: 500, totalBytes: bytes },
            }));
            if (failed.includes(side)) {
                const stage = side === 'base' ? 'compile-editor' : 'compile-web';
                assert.throws(() => run('wechat', stage, dir), { status: 1, stderr: /mock compilation failed/ });
                assert.equal(readSizes(output, side), null);
            } else {
                run('wechat', undefined, dir);
                assert.equal(readSizes(output, side).wechatgame.engineBytes, 1);
            }
        }
        const text = report(readSizes(output, 'base'), readSizes(output, 'head'));
        const rows = text.split('\n').filter(line => line.startsWith('| WeChat |'));
        assert.equal(rows.length, 3);
        for (const row of rows) assert.ok(row.endsWith('| N/A |'));
    });
}

test('CLI failure or an unexpected engine or platform leaves measurements unavailable', t => {
    for (const failure of ['exit', 'engine', 'platform']) {
        const { run, sizes } = fixture(t);
        assert.match(run('douyin', failure), /unavailable for bytedance-mini-game/);
        assert.deepEqual(sizes(), {});
    }
});

test('a missing launch scene produces N/A instead of a size reduction', t => {
    const { run, sizes } = fixture(t);
    run('wechat');
    const before = sizes();
    assert.ok(before.wechatgame.mainBytes > 0);
    assert.match(run('wechat', 'scene'), /unavailable for wechatgame/);
    assert.deepEqual(sizes(), {});
    const rows = report(before, sizes()).split('\n').filter(line => line.startsWith('| WeChat |'));
    assert.equal(rows.length, 3);
    for (const row of rows) assert.ok(row.endsWith('| N/A | N/A |'));
});
