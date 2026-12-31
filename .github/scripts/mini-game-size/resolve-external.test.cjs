'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const skip = spawnSync('bash', ['--version']).status !== 0 && 'Requires bash';
const script = fs.readFileSync(path.join(__dirname, 'resolve-external.sh'), 'utf8');
const resolver = '.github/workflows/get-native-external-version.js';

function run (t, config, stub) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'external version-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    fs.mkdirSync(path.join(cwd, '.github/workflows'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'native'));
    if (stub) fs.writeFileSync(path.join(cwd, resolver), stub);
    else fs.copyFileSync(path.resolve(__dirname, '../../..', resolver), path.join(cwd, resolver));
    if (config !== undefined) fs.writeFileSync(path.join(cwd, 'native/external-config.json'), config);
    const envFile = path.join(cwd, 'job env');
    fs.writeFileSync(envFile, 'EXISTING=ok\n');
    const result = spawnSync('bash', ['-c', script], {
        cwd, encoding: 'utf8', env: { ...process.env, GITHUB_ENV: 'job env' },
    });
    assert.ifError(result.error);
    return { status: result.status, env: fs.readFileSync(envFile, 'utf8').replaceAll('\r\n', '\n') };
}

test('append the external ref from each engine checkout', { skip }, t => {
    for (const checkout of ['v4.0.0-11', 'release/v4']) {
        const result = run(t, JSON.stringify({ from: { checkout } }));
        assert.deepEqual(result, { status: 0, env: 'EXISTING=ok\nEXT_VERSION=' + checkout + '\n' });
    }
});

test('propagate a failed resolver even if it printed a ref', { skip }, t => {
    const result = run(t, undefined, "console.log('v4.0.0-11'); process.exitCode = 17;");
    assert.deepEqual(result, { status: 17, env: 'EXISTING=ok\n' });
});

test('missing or malformed external config leaves the job environment untouched', { skip }, t => {
    for (const config of [undefined, '{']) {
        const result = run(t, config);
        assert.notEqual(result.status, 0);
        assert.equal(result.env, 'EXISTING=ok\n');
    }
});

test('reject missing, blank and multiline external refs before checkout', { skip }, t => {
    for (const checkout of [undefined, null, '', '   ', 'v4\nOTHER=value', 'v4\rnext']) {
        const result = run(t, JSON.stringify({ from: { checkout } }));
        assert.notEqual(result.status, 0);
        assert.equal(result.env, 'EXISTING=ok\n');
    }
});
