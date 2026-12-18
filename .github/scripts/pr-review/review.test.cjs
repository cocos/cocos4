'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { explain } = require('./copilot.cjs');
const { analyze, request, publish, snapshot } = require('./guide.cjs');
const { render } = require('./report.cjs');
const { MARKER, previous, revision, scopeFor } = require('./scope.cjs');

const repo = { owner: 'cocos', repo: 'cocos4' };
const base = { ref: 'v4', sha: 'b'.repeat(40), repo: { id: 1, full_name: 'cocos/cocos4' } };
const head = { ref: 'feature', sha: 'c'.repeat(40), repo: { id: 2, full_name: 'fork/cocos4' } };
const pr = {
    number: 123, state: 'open', draft: false, head, base, html_url: 'https://github.com/cocos/cocos4/pull/123',
    changed_files: 2, additions: 20, deletions: 1,
};
const bot = { login: 'github-actions[bot]' };
const prior = { ...pr, head: { ...head, sha: 'a'.repeat(40) } };
const old = { id: 42, user: bot, body: revision(prior, {}) };
const file = (filename, patch = '+class Test {}') => ({ filename, additions: 10, deletions: 1, changes: 11, patch });
const all = [file('cocos/gfx/device.ts'), file('tests/device.test.ts')];
const comparison = {
    base_commit: prior.head, merge_base_commit: prior.head, status: 'ahead', behind_by: 0,
    files: [file('cocos/reverted.ts')],
};
const run = {
    id: 1, workflow_id: 2, name: '<Native> Linter', event: 'pull_request', status: 'completed', conclusion: 'failure',
    head_branch: head.ref, head_repository: head.repo, head_sha: head.sha, repository: base.repo, pull_requests: [],
};
const context = { repo, payload: { pull_request: pr } };
const completed = { repo, eventName: 'workflow_run', payload: { action: 'completed', repository: base.repo, workflow_run: run } };

function mock (existing = old) {
    const writes = [];
    const rest = {
        pulls: { get: async () => ({ data: pr }), list: async () => ({ data: [pr] }), listFiles: 'files' },
        repos: { compareCommitsWithBasehead: async query => {
            assert.equal(query.basehead, prior.head.sha + '...' + head.sha);
            return { data: comparison };
        } },
        issues: {
            listComments: 'comments',
            updateComment: async request => writes.push(request),
        },
    };
    const paginate = (method, opts, map) => method === 'files' ? [...all] : map({ data: [existing] });
    return { rest, paginate, writes };
}

test('re-review anchors the previous bot guide, including reverted files, and reruns preserve the range', async () => {
    const api = mock();
    await publish(api, context, '', snapshot(pr));
    const [post] = api.writes;
    assert.equal(post.comment_id, old.id);
    assert.equal(previous(post.body).since, prior.head.sha);
    assert.match(post.body, /本轮 1 个文件.*\+10 −1.*全量 2 个文件/);
    assert.match(post.body, /reverted.*\/compare\/a{40}\.\.\.c{40}#diff-/);
    const rerun = mock({ ...old, body: post.body });
    await publish(rerun, context, '', snapshot(pr));
    assert.deepEqual(rerun.writes, []);
});

test('missing markers, retargeting and base updates require the full PR without a compare', async () => {
    const api = mock();
    let calls = 0;
    api.rest.repos.compareCommitsWithBasehead = () => ++calls;
    for (const body of [MARKER, MARKER + '\n<!-- revision bad -->', revision({ ...prior, base: { ...base, ref: 'other' } }, {}),
        revision({ ...prior, base: { ...base, sha: 'd'.repeat(40) } }, {}), revision({ ...prior, number: 999 }, {})]) {
        assert.deepEqual((await scopeFor(api, context, pr, { body })).files, all);
    }
    assert.equal(calls, 0);
});

test('a force push, ambiguous or capped comparison, and API errors retain all files and explain why', async () => {
    for (const change of [{ status: 'diverged' }, { behind_by: 1 }, { merge_base_commit: head },
        { files: Array(300).fill(all[0]) }, { files: [] }, null]) {
        const api = mock();
        api.rest.repos.compareCommitsWithBasehead = async () => {
            if (!change) throw new Error('unreachable');
            return { data: { ...comparison, ...change } };
        };
        await publish(api, context, '', snapshot(pr));
        const [{ body }] = api.writes;
        assert.match(body, /本轮展示完整 PR/);
        assert.equal(previous(body).since, undefined);
        assert.match(body, /device.*\/files#diff-/);
    }
});

test('classification separates generated files and points to config, stubs and related tests without AI', () => {
    const files = [file('tests/__snapshots__/label.snap'), file('cocos/2d/layout-empty.ts'),
        file('cc.config.json', '+ "test": "!context.buildTimeConstants.FEATURE"'),
        file('tests/scripts/feature-build.test.cjs'), file('cocos/2d/utils/text-utils.ts')];
    const body = render({ ...pr, changed_files: 5, additions: 50 }, files);
    assert.match(body, /核心实现 1 · 接口与配置 1 · 替代实现 1 · 测试与示例 1 · 快照与生成文件 1/);
    assert.match(body, /20\.0%/);
    assert.match(body, /关闭 FEATURE .*feature-build/);
    assert.ok(body.indexOf('#### 核心实现') < body.indexOf('#### 快照与生成文件'));
    let order;
    explain(files, ({ patches }) => {
        order = patches.map(p => p.id);
        return {};
    });
    assert.deepEqual(order, [4, 2, 1, 3]);
});

test('publish only applies optional explanations for the identical file range and revision', async () => {
    const api = mock();
    const scope = await scopeFor(api, context, pr, old);
    for (const key of [scope.key, 'other']) {
        await publish(api, context, JSON.stringify({ key, files: [{ id: 0, why: '示例' }] }), snapshot(pr));
    }
    assert.match(api.writes[0].body, /AI · 示例/);
    assert.match(api.writes[1].body, /使用规则摘要/);
});

const signal = { ...run, name: 'PR review request', path: '.github/workflows/pr-review-request.yml', conclusion: 'success' };
const eventFor = workflow_run => ({ ...completed, payload: { ...completed.payload, workflow_run } });

test('only the successful permissionless PR request resolves a revision via GitHub', async () => {
    const api = mock();
    const event = eventFor(signal);
    const resolved = await request(api, event);
    assert.deepEqual(resolved, snapshot(pr));
    assert.equal(resolved.trusted, false);
    for (const change of [{ name: 'Other' }, { path: '.github/workflows/unrelated.yml' }, { event: 'push' },
        { head_sha: prior.head.sha }, { conclusion: 'skipped' }, { conclusion: 'failure' }]) {
        assert.equal(await request(api, eventFor({ ...signal, ...change })), null);
    }
    api.rest.pulls.list = async () => ({ data: [{ ...pr, author_association: 'MEMBER' }] });
    assert.equal((await request(api, event)).trusted, true);
    api.rest.pulls.list = async () => ({ data: [{ ...pr, draft: true }] });
    assert.equal(await request(api, event), null);
    api.rest.pulls.list = async () => ({ data: [pr, { ...pr, number: 456 }] });
    assert.equal(await request(api, event), null);
});

test('disabled AI and a lost author association stop before reading any patch', async () => {
    const api = mock();
    api.paginate = () => assert.fail('an unauthorized analysis must not read patches');
    const expected = snapshot({ ...pr, author_association: 'MEMBER' });
    for (const mode of [undefined, 'false', 'trusted']) {
        assert.deepEqual(await analyze(api, eventFor(signal), expected, mode), {});
    }
});

test('one native Checks link replaces the CI summary without reading Actions or CCTest results', async () => {
    const api = mock();
    let reads = 0;
    Object.defineProperty(api.rest, 'actions', { get () { reads++; throw Error('unexpected Actions lookup'); } });
    const event = eventFor(signal);
    await publish(api, event, '', await request(api, event));
    const [{ body }] = api.writes;
    assert.equal(reads, 0);
    assert.equal(body.split(pr.html_url + '/checks').length, 2);
    assert.doesNotMatch(body, /review-ci|actions\/runs|CCTest|当前提交的 PR 工作流/);
    assert.equal(await request(api, completed), null);
});
