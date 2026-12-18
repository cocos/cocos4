'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { explain } = require('./copilot.cjs');

const files = Array.from({ length: 22 }, (_, id) => ({
    filename: 'cocos/private-' + id + '.ts', patch: '+// confidential patch',
}));
const sensitive = 'fake-token\n::warning::untrusted output\n+// confidential patch';

test('a CLI failure logs only a fixed category and bounded exit code, then stops further calls', () => {
    for (const [message, reason] of [
        ['HTTP 403 Forbidden', 'access-denied'], ['HTTP 403 disabled by policy', 'policy'],
        ['401 bad credentials', 'authentication'], ['insufficient credits', 'quota'],
        ['429', 'rate-limit'], ['ETIMEDOUT', 'timeout'], ['ENOTFOUND', 'network'],
        ['unrecognized issue', 'unknown'],
    ]) {
        const logs = [];
        let calls = 0;
        const notes = explain(files, () => {
            calls++;
            throw Object.assign(Error(sensitive), { stderr: message + '\n' + sensitive, stdout: sensitive, status: 1 });
        }, line => logs.push(line));
        assert.equal(calls, 1);
        assert.deepEqual(notes.files, []);
        assert.deepEqual(logs, ['PR review Copilot batch=1 stage=cli status=failed reason=' + reason + ' exit=1']);
    }
});

test('malformed or unusable responses never echo model text or parser errors', () => {
    for (const [response, stage, reason] of [
        ['', 'json', 'empty-output'], [sensitive, 'json', 'invalid-json'],
        [JSON.stringify({ unexpected: sensitive }), 'validate', 'missing-files'],
        [JSON.stringify({ summary: 'unverified', files: [{ id: 0, why: sensitive }] }), 'validate', 'no-usable-files'],
    ]) {
        const logs = [];
        const batch = reason === 'no-usable-files' ? files.slice(0, 1) : files;
        const notes = explain(batch, () => response, line => logs.push(line));
        assert.deepEqual(notes, { files: [] });
        assert.deepEqual(logs, ['PR review Copilot batch=1 stage=' + stage + ' status=failed reason=' + reason]);
    }
});

test('a later batch failure preserves prior notes without logging them or an arbitrary error status', () => {
    const logs = [];
    const notes = explain(files, ({ overview }) => {
        if (overview) return JSON.stringify({ files: [{ id: 0, why: '调整渲染管线' }] });
        throw Object.assign(Error(sensitive), { code: 'ETIMEDOUT', status: sensitive });
    }, line => logs.push(line));
    assert.equal(notes.files[0].why, '调整渲染管线');
    assert.deepEqual(logs, [
        'PR review Copilot batch=1 stage=validate status=ok count=1',
        'PR review Copilot batch=2 stage=cli status=failed reason=timeout',
    ]);
});
