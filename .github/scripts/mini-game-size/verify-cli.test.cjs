'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const sha256 = createHash('sha256').update('verified').digest('hex');
const url = 'https://example.invalid/cli.zip?version=1&target=win';
const skip = spawnSync('bash', ['-c', 'command -v sha256sum']).status !== 0 && 'Requires bash and sha256sum';
const script = fs.readFileSync(path.join(__dirname, 'verify-cli.sh'), 'utf8');

function run (t, { cached, hit = '', digest = sha256, download = 'verified', source = 'default' } = {}) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-cli-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const archive = path.join(cwd, 'cli.zip');
    const args = path.join(cwd, 'curl.args');
    if (cached) fs.writeFileSync(archive, cached);
    const stub = `curl() { printf '%s\\n' "$@" >> curl.args; printf %s "$DOWNLOAD" > cli.zip; }\n`;
    const result = spawnSync('bash', ['-c', stub + script], {
        cwd, encoding: 'utf8',
        env: { ...process.env, CLI_SOURCE: source, CLI_URL: url, CLI_SHA256: digest, CACHE_HIT: hit, DOWNLOAD: download },
    });
    assert.ifError(result.error);
    return { ...result, args: fs.existsSync(args) ? fs.readFileSync(args, 'utf8').trim().split('\n') : [],
        bytes: fs.existsSync(archive) ? fs.readFileSync(archive, 'utf8') : null };
}

test('a verified cache hit skips curl', { skip }, t => {
    const result = run(t, { cached: 'verified', hit: 'true' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.args, []);
    assert.equal(result.bytes, 'verified');
});

test('missing or partial cache entries use the pinned HTTPS URL', { skip }, t => {
    for (const opts of [{}, { hit: 'false', cached: 'verified' }, { hit: 'true' }]) {
        const result = run(t, opts);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(result.args.slice(-6), ['--proto', '=https', '--output', 'cli.zip', '--', url]);
        assert.equal(result.bytes, 'verified');
    }
});

test('a corrupt hit is replaced by a verified download', { skip }, t => {
    const result = run(t, { cached: 'corrupt', hit: 'true' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /digest mismatch/i);
    assert.equal(result.bytes, 'verified');
});

test('an incorrect downloaded digest fails verification', { skip }, t => {
    const result = run(t, { download: 'corrupt' });
    assert.equal(result.args.at(-1), url);
    assert.equal(result.status, 1, result.stderr);
});

test('malformed digests fail before curl', { skip }, t => {
    const result = run(t, { digest: 'g'.repeat(64) });
    assert.equal(result.status, 1);
    assert.deepEqual(result.args, []);
});

test('manual overrides restrict the URL and redirects to HTTPS', { skip }, t => {
    const result = run(t, { source: 'manual' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.args.slice(-9), ['--proto', '=https', '--location', '--proto-redir', '=https',
        '--output', 'cli.zip', '--', url]);
});
