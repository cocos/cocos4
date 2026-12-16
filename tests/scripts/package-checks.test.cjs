const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { checkArtifacts, checkRejectedBuilds, loadChecks, resolvePresets } = require('../../.github/workflows/package-checks');
const { report } = require('../../.github/workflows/package-size-report');
const presets = require('../../.github/workflows/package-size-presets');

function fixture (t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-checks-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const enabled = { platform: 'PLATFORM_A', features: ['decoder'], nativeCodeBundleMode: 'wasm' };
const disabled = { ...enabled, platform: 'PLATFORM_B' };
const checks = [{
    name: 'decoder.cjs',
    artifacts: [{
        enabled: ({ platform, features }) => platform === 'PLATFORM_A' && features.includes('decoder'),
        files: [/^assets\/decoder-[^/]+\.wasm$/],
        markers: ['registerDecoder', 'decodeFrame'],
    }],
    rejectedBuilds: [{ ...enabled, nativeCodeBundleMode: 'asmjs', error: /decoder requires WASM/ }],
}];

test('presets have distinct safe output names', () => {
    const [sample] = resolvePresets(presets, ['base'], process.cwd());
    assert.throws(() => resolvePresets([sample, sample]), /Duplicate/);
    assert.throws(() => resolvePresets([{ ...sample, name: '../outside' }]), /Invalid/);
    for (const features of [[], () => [], [''], ['base', null]]) {
        assert.throws(() => resolvePresets([{ ...sample, features }]), /Invalid features/);
    }
});

test('load only rule modules and reject an empty check', (t) => {
    const dir = fixture(t);
    fs.writeFileSync(path.join(dir, 'README.md'), 'ignored');
    assert.deepEqual(loadChecks(dir), []);
    fs.writeFileSync(path.join(dir, 'sample.cjs'), 'module.exports = {};');
    assert.throws(() => loadChecks(dir), /sample.cjs/);
});

test('a JS loader cannot satisfy a binary check and nested chunks can supply separate markers', async (t) => {
    const dir = fixture(t);
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.mkdirSync(path.join(dir, 'chunks'));
    fs.writeFileSync(path.join(dir, 'assets/decoder-hash.wasm.js'), 'registerDecoder()');
    await assert.rejects(checkArtifacts(dir, enabled, checks), /must include .*decoder-/);
    fs.writeFileSync(path.join(dir, 'assets/decoder-hash.wasm'), '');
    await assert.rejects(checkArtifacts(dir, enabled, checks), /must include JS marker "decodeFrame"/);
    fs.writeFileSync(path.join(dir, 'chunks/lazy.mjs'), 'decodeFrame()');
    await checkArtifacts(dir, enabled, checks);
    await assert.rejects(checkArtifacts(dir, disabled, checks), /must exclude .*decoder-/);
});

test('a build with no assets can still leak feature code', async (t) => {
    const dir = fixture(t);
    await assert.rejects(checkArtifacts(dir, disabled, checks), /Empty package/);
    await assert.rejects(checkArtifacts(path.join(dir, 'missing'), disabled, checks), { code: 'ENOENT' });
    fs.writeFileSync(path.join(dir, 'main.js'), 'core()');
    await checkArtifacts(dir, disabled, checks);
    fs.writeFileSync(path.join(dir, 'main.js'), 'decodeFrame()');
    for (const options of [disabled, { ...enabled, features: ['other'] }]) {
        await assert.rejects(checkArtifacts(dir, options, checks), /decoder.cjs.*must exclude JS marker "decodeFrame"/);
    }
});

test('a single string cannot be interpreted as a list of one-character markers', async (t) => {
    const dir = fixture(t);
    fs.writeFileSync(path.join(dir, 'main.js'), 'b + a');
    const invalid = [{ name: 'sample', artifacts: [{ enabled: () => true, markers: 'ab' }] }];
    await assert.rejects(checkArtifacts(dir, enabled, invalid), /invalid markers/);
});

test('negative builds skip unavailable features and accept only the expected failure', async () => {
    let calls = 0;
    let folder;
    const build = ({ out }) => {
        ++calls;
        folder = out;
        throw new Error('decoder requires WASM');
    };
    await checkRejectedBuilds('engine', [], checks, build);
    assert.equal(calls, 0);
    await checkRejectedBuilds('engine', ['decoder'], checks, build);
    assert.equal(calls, 1);
    assert.ok(!fs.existsSync(folder));
    await assert.rejects(checkRejectedBuilds('engine', ['decoder'], checks, async () => {}), /expected PLATFORM_A/);
    await assert.rejects(checkRejectedBuilds('engine', ['decoder'], checks, async () => { throw new Error('unrelated'); }),
        /expected PLATFORM_A/);
});

test('the same presets drive the report for any platform without a new workflow step', () => {
    const entries = [
        { name: 'a', title: 'A', group: 'Platform 1' },
        { name: 'b', title: 'B', group: 'Platform 2' },
        { name: 'c', title: 'C', group: 'Platform 1' },
    ];
    const sizes = { a: 12, b: 7, c: 10 };
    const result = report('out', entries, (dir) => dir.includes('compare-base') ? 10 : sizes[dir.at(-1)]);
    assert.equal(result.match(/Platform 1/g).length, 1);
    assert.match(result, /Platform 1.*A .*\+2 bytes.*C .*✅ 0 bytes.*Platform 2.*B .*-3 bytes/s);
});
