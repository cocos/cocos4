'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { explain } = require('./copilot.cjs');
const { analyze, refresh, request, publish, snapshot } = require('./guide.cjs');
const { render } = require('./report.cjs');
const { MARKER, previous, revision, scopeFor } = require('./scope.cjs');
const { summary, replaceSummary } = require('./summary.cjs');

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
            listComments: 'comments', getComment: async () => ({ data: existing }),
            updateComment: async request => writes.push(request),
        },
        actions: { listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [run] } }) },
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

test('refresh preserves notes and range, ignores obsolete comments, duplicate events and lost reads', async () => {
    const original = { ...old, body: render(pr, comparison.files, { files: [{ id: 0, why: '原说明' }] },
        { since: prior.head.sha, ci: summary(pr, { runs: [] }, []) }) };
    const api = mock(original);
    await refresh(api, completed);
    const [post] = api.writes;
    assert.equal(post.comment_id, original.id);
    assert.match(post.body, /失败 1/);
    assert.match(post.body, /AI · 原说明/);
    assert.equal(replaceSummary(post.body, summary(pr, { runs: [] }, [])), original.body);
    for (const existing of [old, { ...old, body: post.body }, { ...original, user: { login: 'author' } }]) {
        const other = mock(existing);
        await refresh(other, completed);
        assert.deepEqual(other.writes, []);
    }
    api.rest.issues.getComment = async () => ({ data: old });
    await refresh(api, completed);
    api.rest.issues.getComment = async () => ({ data: original });
    api.rest.actions.listWorkflowRunsForRepo = async () => ({ data: { workflow_runs: [] } });
    await refresh(api, completed);
    api.rest.actions.listWorkflowRunsForRepo = async () => { throw Error('unavailable'); };
    await refresh(api, completed);
    assert.equal(api.writes.length, 1);
});

test('CI keeps skipped and unknown states separate and links only matching historical bot reports', () => {
    const body = '@user, Please check the result of \x60run test cases\x60:\n- Test Platform: PR-Test\n'
        + '- Task Result: FAIL\n- GitHub Action: https://github.com/cocos/cocos4/actions/runs/99\n'
        + '| web-mobile | PASS | PASS | FAIL |  | draw-scene |';
    const comments = [{ id: 10, user: bot, body }, { id: 11, user: { login: 'other' }, body },
        { id: 12, user: bot, body: body.replace('cocos/cocos4', 'other/repo') }];
    const runs = [run, { ...run, id: 9, conclusion: 'skipped', name: 'run test cases' },
        { ...run, id: 10, conclusion: null, name: '@user [link](https://bad)' }];
    const block = summary(pr, { runs, truncated: true }, comments);
    assert.match(block, /不完整/);
    assert.match(block, /失败 1 · 待核实 1 · 跳过 1/);
    assert.match(block, /未确认提交.*web-mobile \/ draw-scene.*issuecomment-10/);
    assert.doesNotMatch(block, /issuecomment-1[12]|@user|https:\/\/bad|通过/);
    assert.match(summary(pr, { runs: [] }, []), /尚无可确认/);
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

test('the notification never counts as a successful test or CI workflow', async () => {
    const api = mock();
    api.rest.actions.listWorkflowRunsForRepo = async () => ({ data: { workflow_runs: [signal] } });
    const event = eventFor(signal);
    await publish(api, event, '', await request(api, event));
    const [{ body }] = api.writes;
    assert.match(body, /尚无可确认的检查结果/);
    assert.doesNotMatch(body, /PR review request|通过 1/);
});
