'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { resolveCli } = require('./resolve-cli.cjs');
const { report } = require('./report.cjs');

const url = 'https://download.cocos.org/CocosSDK/cocos-cli-win-261201123456-0.2.0-beta.4.zip';
const sha256 = 'a4'.repeat(32);

test('absent and empty variables select the same versioned Windows ZIP without a network request', () => {
    const cli = resolveCli();
    assert.deepEqual(resolveCli({ url: '', sha256: '' }), cli);
    assert.equal(cli.source, 'default');
    assert.match(cli.build, /^\d{12}$/);
    assert.match(cli.version, /^\d+\.\d+\.\d+/);
    assert.equal(cli.url, 'https://download.cocos.org/CocosSDK/cocos-cli-win-' + cli.build + '-' + cli.version + '.zip');
    assert.match(cli.sha256, /^[a-f0-9]{64}$/);
    const text = report(null, null, cli);
    assert.ok(text.includes(cli.version) && text.includes(cli.build) && text.includes(cli.sha256.slice(0, 12)));
    assert.match(text, /repository default/);
});

test('both repository variables replace the default URL and SHA-256 together', () => {
    const manual = resolveCli({ url, sha256: sha256.toUpperCase() });
    assert.deepEqual(manual, { url, sha256, source: 'manual', version: '0.2.0-beta.4', build: '261201123456' });
    assert.match(report(null, null, manual), /0\.2\.0-beta\.4.*manual pin.*a4a4a4a4a4a4/);
    const custom = resolveCli({ url: 'https://example.org/stable.zip', sha256 });
    assert.equal(custom.source, 'manual');
    assert.equal(custom.version, '');
});

test('partial or invalid overrides skip the build and never leak input into the report', () => {
    for (const pin of [{ url }, { sha256 }, { url, sha256: '' }, { url: '', sha256 }]) {
        assert.deepEqual(resolveCli(pin), { reason: 'partial-pin' });
    }
    for (const pin of [{ url, sha256: 'bad' }, { url: 'http://example.org/test.zip', sha256 },
        { url: 'https://test:password@example.org/test.zip', sha256 }, { url: url + '\nBAD=1', sha256 }]) {
        const cli = resolveCli(pin);
        assert.deepEqual(cli, { reason: 'invalid-pin' });
        const text = report(null, null, cli);
        assert.match(text, /Not measured.*invalid/);
        assert.doesNotMatch(text, /password|BAD=1|Before/);
    }
});

test('the Actions entry point emits only the selected pair and its metadata or a skip reason', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-output-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const output = path.join(dir, 'output');
    for (const pin of [{}, { url, sha256 }, { sha256 }]) {
        fs.writeFileSync(output, '');
        execFileSync(process.execPath, [require.resolve('./resolve-cli.cjs')], {
            env: { ...process.env, CLI_URL: pin.url || '', CLI_SHA256: pin.sha256 || '', GITHUB_OUTPUT: output },
        });
        const lines = fs.readFileSync(output, 'utf8').trim().split('\n');
        assert.deepEqual(Object.fromEntries(lines.map(line => line.split('='))), resolveCli(pin));
    }
});
