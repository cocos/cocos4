'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findPull } = require('./request.cjs');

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
    created_at: '2026-12-18T02:53:25Z', pull_requests: [], name: 'PR review request', path: '.github/workflows/pr-review-request.yml',
    id: 101, status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/',
};
const context = { repo, eventName: 'workflow_run', payload: { action: 'completed', repository, workflow_run: run } };

function api (pulls = [pr]) {
    return { rest: {
        pulls: { list: async query => {
            assert.deepEqual(query, { ...repo, state: 'open', head: 'author:feat/arabic', per_page: 100 });
            return { data: pulls };
        } },
    } };
}

test('a fork with empty links resolves to the unique open PR', async () => {
    assert.deepEqual(await findPull(api(), context), pr);
});

test('reject other events, branches, forks, base refs, earlier runs and inconsistent PR links', async () => {
    for (const change of [
        { event: 'push' }, { head_sha: 'stale' }, { head_branch: 'other' },
        { head_repository: repository }, { repository: fork }, { created_at: '2026-12-01T00:00:00Z' },
        { pull_requests: [{ number: 526 }] }, { pull_requests: [{ number: 508, base: { ref: 'other' } }] },
        { pull_requests: [{ number: 508, head: { repo: { id: 3 } } }] },
    ]) {
        const other = { ...run, ...change };
        const github = api();
        assert.equal(await findPull(github, { ...context, payload: { ...context.payload, workflow_run: other } }), null);
    }
});

test('the request ignores drafts, closed or updated PRs, and incomplete or unrelated events', async () => {
    for (const change of [{ draft: true }, { state: 'closed' }, { head: { ...pr.head, sha: 'newer' } }]) {
        assert.equal(await findPull(api([{ ...pr, ...change }]), context), null);
    }
    for (const change of [{ repository: fork }, { action: 'requested' }, { workflow_run: { ...run, status: 'queued' } }]) {
        assert.equal(await findPull(api(), { ...context, payload: { ...context.payload, ...change } }), null);
    }
});

test('ambiguous fork runs are withheld, explicit links remain usable', async () => {
    const linked = { ...run, id: 100, pull_requests: [{ number: 508, head: pr.head, base: pr.base }] };
    const github = api([pr, { ...pr, number: 526, base: { ...pr.base, ref: 'other' } }]);
    assert.equal(await findPull(github, context), null);
    assert.deepEqual(await findPull(github, { ...context, payload: { ...context.payload, workflow_run: linked } }), pr);
});

test('withhold the guide if the fork lookup fails', async () => {
    const github = api();
    github.rest.pulls.list = async () => { throw new Error('forbidden'); };
    assert.equal(await findPull(github, context), null);
});
