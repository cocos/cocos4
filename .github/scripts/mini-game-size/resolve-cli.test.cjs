'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { resolveCli } = require('./resolve-cli.cjs');
const { report } = require('./report.cjs');

const url = 'https://download.cocos.org/CocosSDK/cocos-cli-win-261229134751-0.2.0-beta.5.zip';
const sha256 = 'a4'.repeat(32);
const version = '0.2.0-beta.5';
const build = '261229134751';
const manifest = { schemaVersion: 1, releaseType: 'nodejs', platform: 'win32', arch: 'x64', url, version, sha256 };
const response = item => async () => new Response(JSON.stringify(item));

test('resolve a single validated Windows CLI and identify the release in the report', async () => {
    const calls = [];
    const cli = await resolveCli({}, async (uri, options) => {
        calls.push({ uri, options });
        return new Response(JSON.stringify(manifest));
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].uri, 'https://download.cocos.org/CocosSDK/latest-win.json');
    assert.equal(calls[0].options.redirect, 'error');
    assert.ok(calls[0].options.signal instanceof AbortSignal);
    assert.deepEqual(cli, { url, sha256, source: 'manifest', version, build });
    const text = report(null, null, cli);
    assert.match(text, /0\.2\.0-beta\.5.*latest-win\.json.*261229134751.*a4a4a4a4a4a4/);
    const stable = { ...manifest, version: '1.2.3', url: url.replace(version, '1.2.3') };
    assert.equal((await resolveCli({}, response(stable))).version, stable.version);
});

test('both repository variables pin the CLI without consulting the manifest', async () => {
    let calls = 0;
    const fetchImpl = () => { ++calls; };
    const manual = await resolveCli({ url, sha256: sha256.toUpperCase() }, fetchImpl);
    assert.deepEqual(manual, { url, sha256, source: 'manual', version, build });
    assert.match(report(null, null, manual), /0\.2\.0-beta\.5.*manual pin.*a4a4a4a4a4a4/);
    const custom = await resolveCli({ url: 'https://example.org/stable.zip', sha256 }, fetchImpl);
    assert.equal(custom.source, 'manual');
    assert.equal(custom.version, '');
    for (const pin of [{ url }, { sha256 }]) {
        assert.deepEqual(await resolveCli(pin, fetchImpl), { reason: 'partial-pin' });
    }
    for (const pin of [{ url, sha256: 'bad' }, { url: 'http://example.org/test.zip', sha256 },
        { url: 'https://test:password@example.org/test.zip', sha256 }, { url: url + '\nBAD=1', sha256 }]) {
        assert.deepEqual(await resolveCli(pin, fetchImpl), { reason: 'invalid-pin' });
    }
    assert.equal(calls, 0);
});

test('reject mismatched metadata, other archive types, unsafe URLs and invalid digests', async () => {
    for (const bad of [{ schemaVersion: 2 }, { arch: 'arm64' }, { releaseType: 'electron' }, { platform: 'darwin' },
        { sha256: 'sha256:' + sha256 }, { sha256: sha256.slice(1) }, { sha256: [sha256] }, { sha256: 'g'.repeat(64) },
        { version: '2.0.0' }, { url: url.replace('https:', 'http:') }, { url: url.replace('.org', '.org.invalid') },
        { url: url.replace('win-', 'mac-') }, { url: url.replace('261229134751', '12') }, { url: url + '?a=1' },
        { url: url + '\nBAD=1' }, ...['0.1.0+build', '01.2.3', '1.2.3-beta.04', '1.2.3-abc_d']
            .map(tag => ({ url: url.replace(version, tag), version: tag }))]) {
        assert.deepEqual(await resolveCli({}, response({ ...manifest, ...bad })), { reason: 'invalid-manifest' });
    }
});

test('bad responses skip the comparison without exposing remote text', async () => {
    for (const fetchImpl of [async () => { throw new Error('@someone'); }, async () => new Response('@someone', { status: 404 })]) {
        const cli = await resolveCli({}, fetchImpl);
        assert.equal(cli.reason, 'manifest-unavailable');
        const text = report(null, null, cli);
        assert.match(text, /Not measured.*download.*latest-win/);
        assert.doesNotMatch(text, /@someone|Before/);
    }
    for (const data of ['{', JSON.stringify(manifest) + ' '.repeat(16384)]) {
        const cli = await resolveCli({}, async () => new Response(data));
        assert.equal(cli.reason, 'invalid-manifest');
        assert.match(report(null, null, cli), /Not measured.*failed validation/);
    }
});
