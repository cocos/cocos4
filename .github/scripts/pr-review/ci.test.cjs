'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checksFor, findPull } = require('./ci.cjs');

const repo = { owner: 'cocos', repo: 'cocos4' };
const repository = { id: 1, full_name: 'cocos/cocos4' };
const fork = { id: 2, full_name: 'author/cocos4' };
const pr = {
    number: 508, state: 'open', draft: false, created_at: '2026-12-16T06:19:53Z',
    head: { ref: 'feat/arabic', sha: 'a'.repeat(40), repo: fork },
    base: { ref: 'develop', repo: repository },
};
const run = {
    event: 'pull_request', repository, head_repository: fork, head_branch: pr.head.ref, head_sha: pr.head.sha,
    created_at: '2026-12-18T02:53:25Z', pull_requests: [], workflow_id: 1, name: 'Compile',
    id: 101, status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/',
};
const context = { repo, eventName: 'workflow_run', payload: { action: 'completed', repository, workflow_run: run } };

function api (runs, pulls = [pr], count = runs.length) {
    return { rest: {
        actions: { listWorkflowRunsForRepo: async query => {
            assert.deepEqual(query, { ...repo, event: 'pull_request', head_sha: pr.head.sha, per_page: 100 });
            return { data: { workflow_runs: runs, total_count: count } };
        } },
        pulls: { list: async query => {
            assert.deepEqual(query, { ...repo, state: 'open', head: 'author:feat/arabic', per_page: 100 });
            return { data: pulls };
        } },
    } };
}

test('fork with empty links resolves uniquely and keeps only the latest run per workflow', async () => {
    const github = api([
        { ...run, workflow_id: 2, name: 'Tests', id: 103, conclusion: 'skipped' },
        { ...run, id: 102, status: 'queued', conclusion: null },
        { ...run, workflow_id: 3, id: 104, conclusion: 'failure' },
        run,
    ]);
    assert.deepEqual(await findPull(github, context), pr);
    assert.deepEqual(await checksFor(github, context, pr), { runs: [
        { name: 'Compile', id: 102, status: 'queued', conclusion: null },
        { name: 'Compile', id: 104, status: 'completed', conclusion: 'failure' },
        { name: 'Tests', id: 103, status: 'completed', conclusion: 'skipped' },
    ] });
});

test('reject other events, branches, forks, base refs, earlier runs and inconsistent PR links', async () => {
    for (const change of [
        { event: 'push' }, { head_sha: 'stale' }, { head_branch: 'other' },
        { head_repository: repository }, { repository: fork }, { created_at: '2026-12-01T00:00:00Z' },
        { pull_requests: [{ number: 526 }] }, { pull_requests: [{ number: 508, base: { ref: 'other' } }] },
        { pull_requests: [{ number: 508, head: { repo: { id: 3 } } }] },
    ]) {
        const other = { ...run, ...change };
        const github = api([other]);
        assert.deepEqual(await checksFor(github, context, pr), { runs: [] });
        assert.equal(await findPull(github, { ...context, payload: { ...context.payload, workflow_run: other } }), null);
    }
});

test('refresh ignores drafts, closed or updated PRs, and incomplete or unrelated events', async () => {
    for (const change of [{ draft: true }, { state: 'closed' }, { head: { ...pr.head, sha: 'newer' } }]) {
        assert.equal(await findPull(api([run], [{ ...pr, ...change }]), context), null);
    }
    for (const change of [{ repository: fork }, { action: 'requested' }, { workflow_run: { ...run, status: 'queued' } }]) {
        assert.equal(await findPull(api([run]), { ...context, payload: { ...context.payload, ...change } }), null);
    }
});

test('ambiguous fork runs are withheld, explicit links remain usable', async () => {
    const linked = { ...run, id: 100, pull_requests: [{ number: 508, head: pr.head, base: pr.base }] };
    const github = api([run, linked], [pr, { ...pr, number: 526, base: { ...pr.base, ref: 'other' } }]);
    assert.equal(await findPull(github, context), null);
    assert.deepEqual(await findPull(github, { ...context, payload: { ...context.payload, workflow_run: linked } }), pr);
    assert.deepEqual(await checksFor(github, context, pr), {
        runs: [{ name: 'Compile', id: 100, status: 'completed', conclusion: 'success' }], unavailable: true,
    });
});

test('distinguish no checks, partial responses and API failures without blocking the guide', async () => {
    assert.deepEqual(await checksFor(api([]), context, pr), { runs: [] });
    assert.equal((await checksFor(api([run], [pr], 101), context, pr)).truncated, true);
    const github = api([run]);
    github.rest.pulls.list = async () => { throw new Error('forbidden'); };
    assert.equal(await findPull(github, context), null);
    assert.deepEqual(await checksFor(github, context, pr), { runs: [], unavailable: true });
    github.rest.actions.listWorkflowRunsForRepo = async () => { throw new Error('timeout'); };
    assert.deepEqual(await checksFor(github, context, pr), { runs: [], unavailable: true });
});
