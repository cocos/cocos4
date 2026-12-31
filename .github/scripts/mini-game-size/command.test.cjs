'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { selectCommand, postResult } = require('./command.cjs');

function fixture (body = '@cocos-robot run douyin package size', permission = 'write') {
    const issue = { number: 597, state: 'open', pull_request: {} };
    const comment = { user: { login: 'reviewer' }, body };
    const context = {
        eventName: 'issue_comment', payload: { action: 'created', issue, comment },
        repo: { owner: 'cocos', repo: 'cocos4' }, serverUrl: 'https://github.com', runId: 123,
    };
    const pr = { state: 'open', head: { sha: 'fork-head' }, base: { ref: 'release/v4', sha: 'main-base' }, merge_commit_sha: 'test-merge' };
    const tip = { sha: pr.base.sha };
    const merge = { sha: 'test-merge', parents: [{ sha: pr.base.sha }, { sha: pr.head.sha }] };
    const comments = [];
    const github = { rest: {
        git: { getRef: async args => {
            assert.deepEqual(args, { ...context.repo, ref: 'heads/' + pr.base.ref });
            return { data: { object: tip } };
        } },
        repos: {
            getCollaboratorPermissionLevel: async ({ username }) => {
                assert.equal(username, 'reviewer');
                return { data: { permission } };
            },
            getCommit: async ({ ref }) => {
                assert.equal(ref, pr.merge_commit_sha);
                return { data: merge };
            },
        },
        pulls: { get: async ({ pull_number }) => {
            assert.equal(pull_number, issue.number);
            return { data: pr };
        } },
        issues: { createComment: async data => comments.push(data) },
    } };
    return { github, context, core: { notice () {} }, pr, merge, tip, comments };
}

test('allow only exact new commands on open PRs from writers', async () => {
    for (const body of ['@cocos-robot run test cases', '@cocos-robot run all package size',
        '> @cocos-robot run douyin package size', '@cocos-robot run douyin package size\nmore']) {
        assert.equal(await selectCommand(fixture(body), {}), undefined);
    }
    for (const role of ['read', 'triage', 'none']) {
        for (const platform of ['douyin', 'taobao']) {
            const f = fixture('@cocos-robot run ' + platform + ' package size', role);
            assert.equal(await selectCommand(f, {}), undefined);
        }
    }
    for (const change of [{ issue: { state: 'open' } }, { action: 'edited' }, { issue: { state: 'closed', pull_request: {} } }]) {
        const f = fixture();
        Object.assign(f.context.payload, change);
        assert.equal(await selectCommand(f, {}), undefined);
    }
});

test('pin the two parents of the current merge and reject conflicts or a stale merge ref', async () => {
    const f = fixture();
    const result = await selectCommand(f, {});
    assert.deepEqual([result.platform, result.base, result.head, result.merge, result.cli.source],
        ['douyin', 'main-base', 'fork-head', 'test-merge', 'default']);
    f.pr.head.sha = 'new';
    await assert.rejects(selectCommand(f, {}), /changed/);
    f.pr.mergeable = false;
    await assert.rejects(selectCommand(f, {}), /conflicts/);
});

test('reject a stale test merge and skip replies after the target branch advances', async () => {
    for (const platform of ['douyin', 'taobao']) {
        const f = fixture('@cocos-robot run ' + platform + ' package size');
        const selection = await selectCommand(f, {});
        f.tip.sha = 'new-base';
        await assert.rejects(selectCommand(f, {}), /changed/);
        await postResult(f, selection);
        assert.equal(f.comments.length, 0);
    }
});

test('skip replies after closing or retargeting the PR even when the new branch points to the same commit', async () => {
    const f = fixture();
    const selection = await selectCommand(f, {});
    f.pr.base.ref = 'new-target';
    await postResult(f, selection);
    f.pr.base.ref = 'release/v4';
    f.pr.state = 'closed';
    await postResult(f, selection);
    assert.equal(f.comments.length, 0);
});

test('pin and report each platform against the live first parent when PR base metadata lags', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'size-command-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [platform, id, label] of [['douyin', 'bytedance-mini-game', 'Douyin'], ['taobao', 'taobao-mini-game', 'Taobao']]) {
        const f = fixture(' @cocos-robot run ' + platform + ' package size\r\n', 'admin');
        f.pr.base.sha = 'old-base';
        const request = await selectCommand(f, {});
        assert.equal(request.base, f.merge.parents[0].sha);
        for (const side of ['base', 'head']) {
            const out = path.join(dir, 'mini-game-size-' + side);
            fs.mkdirSync(out, { recursive: true });
            fs.writeFileSync(path.join(out, 'sizes.json'), JSON.stringify({
                [id]: { mainBytes: 120, totalBytes: 120, engineBytes: side === 'head' ? 101 : 100, text: '@unexpected' },
            }));
        }
        await postResult(f, request, dir);
        const [{ issue_number, body }] = f.comments;
        assert.equal(issue_number, 597);
        assert.ok(body.includes('Base `main-ba`'));
        assert.equal(body.split('| ' + label + ' |').length - 1, 3);
        assert.match(body, /100 \| 101 \| ⚠️ \+1/);
        assert.doesNotMatch(body, /Interface Check Report|@unexpected|WeChat|N\/A/);
        f.pr.head.sha = 'new';
        await postResult(f, request, dir);
        assert.equal(f.comments.length, 1);
    }
});

test('an incomplete override leaves a clear explanation without a build', async () => {
    const f = fixture();
    const request = await selectCommand(f, { CLI_SHA256: 'a'.repeat(64) });
    assert.equal(request.cli.url, undefined);
    await postResult(f, request);
    assert.match(f.comments[0].body, /Not measured.*MINIGAME_SIZE_CLI_URL/);
});
