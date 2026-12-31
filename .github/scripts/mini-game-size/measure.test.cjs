'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { measure } = require('./measure.cjs');

const scene = 'db://assets/scene-2d.scene';
const sceneId = '9b480dee-15d7-447a-8876-d47a1ce92738';
const compressedId = '9bSA3uFddEeoh21Hoc6Sc4';
const sceneFile = 'assets/main/import/9b/' + sceneId + '.json';

function build (t, platform = 'wechatgame', game = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-size-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    function write (file, content) {
        const name = path.join(dir, file);
        fs.mkdirSync(path.dirname(name), { recursive: true });
        fs.writeFileSync(name, content);
    }
    const settings = JSON.stringify({
        engine: { platform }, launch: { launchScene: scene }, assets: { remoteBundles: [] },
    });
    const manifest = JSON.stringify(game);
    write('src/settings.json', settings);
    write('game.json', manifest);
    write('game.js', '中文');
    const main = JSON.stringify({ scenes: { [scene]: 0 }, uuids: [compressedId] });
    write('assets/main/config.json', main);
    write(sceneFile, 'scene');
    write('cocos-js/cc.js', 'cc');
    const bytes = Buffer.byteLength(settings + manifest + main + '中文ccscene');
    return { dir, write, bytes, read: () => measure(dir, platform) };
}

test('count file bytes, excluding metadata, maps, hidden files and remote payloads', t => {
    for (const platform of ['wechatgame', 'bytedance-mini-game', 'taobao-mini-game']) {
        const { write, bytes, read } = build(t, platform);
        for (const file of ['project.config.json', 'project.private.config.json', 'mini.project.json',
            'project.tt.json', 'cocos.compile.config.json', 'remote/a', '.DS_Store', 'src/.hidden/b', 'cocos-js/cc.js.map']) {
            write(file, 'skip');
        }
        write('assets/icon.png', 'image');
        write('web-adapter.js', 'abc');
        assert.deepEqual(read(), { mainBytes: bytes + 8, engineBytes: 2, totalBytes: bytes + 8 });
    }
});

test('match whole roots and count engine subpackages once in both engine and total', t => {
    for (const field of ['subpackages', 'subPackages']) {
        const { write, bytes, read } = build(t, 'wechatgame', {
            [field]: [{ root: './subpackages/main/' }, { root: 'cocos-js/assets' }],
        });
        write('subpackages/main/game.js', 'abc');
        write('subpackages/main-extra/game.js', 'xy');
        write('cocos-js/assets/demo.wasm', '1234');
        assert.deepEqual(read(), { mainBytes: bytes + 2, engineBytes: 6, totalBytes: bytes + 9 });
    }
});

test('reject incomplete or mismatched builds', t => {
    const { dir, write, read } = build(t);
    assert.throws(() => measure(dir, 'bytedance-mini-game'), /platform/);
    write('game.js', '');
    assert.throws(read, /game.js/);
    write('game.js', 'ok');
    fs.unlinkSync(path.join(dir, 'cocos-js/cc.js'));
    assert.throws(read, /cc.js/);
});

test('reject a symlink in the build', t => {
    const { dir, read } = build(t);
    const link = path.join(dir, 'cocos-js/cc.js');
    fs.unlinkSync(link);
    try {
        fs.symlinkSync(path.join(dir, 'game.js'), link);
    } catch (error) {
        if (process.platform === 'win32' && error.code === 'EPERM') {
            return t.skip('Windows denied permission to create a symlink');
        }
        throw error;
    }
    assert.throws(read, /non-regular/);
});

test('reject invalid, overlapping and missing subpackages', t => {
    const { write, read } = build(t);
    for (const subpackages of [null, {}, [{}], [{ root: '../assets' }], [{ root: '/assets' }],
        [{ root: 'assets' }, { root: 'assets/x' }], [{ root: 'missing' }]]) {
        write('game.json', JSON.stringify({ subpackages }));
        assert.throws(read, /subpackage/);
    }
});

test('reject empty, missing or remote scene payloads', t => {
    const { dir, write, read } = build(t);
    const settings = JSON.parse(fs.readFileSync(path.join(dir, 'src/settings.json'), 'utf8'));
    for (const change of [{ launch: {} }, { assets: { remoteBundles: ['main'] } }]) {
        write('src/settings.json', JSON.stringify({ ...settings, ...change }));
        assert.throws(read, /scene/);
    }
    write('src/settings.json', JSON.stringify(settings));
    const config = fs.readFileSync(path.join(dir, 'assets/main/config.json'));
    write('assets/main/config.json', '{}');
    assert.throws(read, /scene/);
    write('assets/main/config.json', config);
    write(sceneFile, '');
    assert.throws(read, /main bundle/);
});

test('a different import cannot replace a missing or empty launch scene pack', t => {
    const { dir, write, read } = build(t);
    fs.unlinkSync(path.join(dir, sceneFile));
    write('assets/main/config.json', JSON.stringify({
        scenes: { [scene]: 0 }, uuids: [compressedId, 'fcmR3XADNLgJ1ByKhqcC5Z'],
        packs: { aa1234567: [0], bb7654321: [1] },
    }));
    write('assets/main/import/bb/bb7654321.json', 'other');
    assert.throws(read, /main bundle/);
    write('assets/main/import/aa/aa1234567.json', '');
    assert.throws(read, /main bundle/);
    write('assets/main/import/aa/aa1234567.json', 'pack');
    assert.ok(read().mainBytes > 0);
});

test('resolve a standalone scene by its UUID, including a compressed UUID at index zero', t => {
    const { dir, write, read } = build(t);
    write('assets/main/import/9b/other.json', 'other');
    fs.unlinkSync(path.join(dir, sceneFile));
    assert.throws(read, /main bundle/);
    write(sceneFile, 'scene');
    assert.ok(read().mainBytes > 0);
    write('assets/main/config.json', JSON.stringify({ scenes: { [scene]: 0 }, uuids: [sceneId] }));
    assert.ok(read().mainBytes > 0);
    for (const index of [1, -1, null]) {
        write('assets/main/config.json', JSON.stringify({ scenes: { [scene]: index }, uuids: [sceneId] }));
        assert.throws(read, /main bundle/);
    }
});

test('use the declared pack, extension and version even when a loose scene import exists', t => {
    const { write, read } = build(t);
    write('assets/main/config.json', JSON.stringify({
        scenes: { [scene]: 1 }, uuids: ['fcmR3XADNLgJ1ByKhqcC5Z', compressedId, 'aa1234567'],
        packs: { aa1234567: [0, 1] }, extensionMap: { '.cconb': [0, 1] },
        versions: { import: [2, 'ab123'] },
    }));
    write('assets/main/import/aa/aa1234567.bin', 'old');
    write('assets/main/import/aa/aa1234567.ab123.json', 'wrong extension');
    assert.throws(read, /main bundle/);
    write('assets/main/import/aa/aa1234567.ab123.bin', 'pack');
    assert.ok(read().mainBytes > 0);
});

test('prefer the scene-only pack over a shared pack as the loader does', t => {
    const { write, read } = build(t);
    write('assets/main/config.json', JSON.stringify({
        scenes: { [scene]: 0 }, uuids: [compressedId, 'fcmR3XADNLgJ1ByKhqcC5Z'],
        packs: { aa1234567: [0, 1], bb7654321: [0] }, versions: { import: ['bb7654321', '123ab'] },
    }));
    write('assets/main/import/aa/aa1234567.json', 'shared');
    assert.throws(read, /main bundle/);
    write('assets/main/import/bb/bb7654321.123ab.json', 'scene');
    assert.ok(read().mainBytes > 0);
});
