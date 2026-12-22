'use strict';

// node --test .github/scripts/cctest/pr-dedupe.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const yaml = require('js-yaml');

const workflow = '.github/workflows/run_test_cases.yml';
const jobs = file => yaml.load(fs.readFileSync(path.resolve(__dirname, '../../..', file), 'utf8')).jobs;
const main = jobs(workflow);
const feedback = jobs('.github/workflows/run_test_cases_pr_comment.yml');
const gate = main['Reserve-PR-Tests'];
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const compile = step => new AsyncFunction('github', 'context', 'core', 'process', 'require', step.with.script);
const reserve = compile(gate.steps.find(step => step.id === 'reserve'));

// PR #531. Both devices checked out the same SHA, even though GitHub reports the
// default branch SHA on issue_comment. The PR association arrays were empty.
const head = 'a1a9119f76f8f94f6c0a9ab46cb20cf771cecb23';
const next = '6229c7574de4518ed8c0ac3944f63b89c2e05484';
const auto = { id: 50970481194, event: 'pull_request', path: workflow, head_sha: head, pull_requests: [],
    created_at: '2026-12-22T04:16:09Z', updated_at: '2026-12-22T05:55:51Z' };
const comment = { id: 50973508719, event: 'issue_comment', path: workflow, pull_requests: [],
    head_sha: 'a6321af38bcfbd8026e7663c3fde2faaa7876eec', created_at: '2026-12-22T04:36:37Z' };
const after = '2026-12-22T05:56:01Z';

async function request (run, { owners = [], number = 531, sha = head, edited, plan, fail = false } = {}) {
    const pr = { number, head: { sha } };
    const payload = run.event === 'pull_request'
        ? { pull_request: { head: { sha: run.head_sha }, updated_at: run.created_at } }
        : { comment: { created_at: run.created_at, updated_at: edited } };
    const context = { repo: { owner: 'cocos', repo: 'cocos4' }, issue: { number }, runId: run.id,
        eventName: run.event, payload };
    const env = { STANDARD: String(!plan), CUSTOM: String(plan === 'PR-TEST-DEFERRED'),
        SELECTION: plan && plan !== 'PR-TEST-DEFERRED' ? JSON.stringify({ pr: number, head: sha, plan }) : '',
        GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'cocos/cocos4',
        GITHUB_RUN_ATTEMPT: '1', RUNNER_TEMP: '/mock' };
    const outputs = {}, files = {}, notices = [];
    const summary = { addRaw () { return this; }, addLink () { return this; }, addEOL () {}, write () {} };
    const core = { summary, notice: msg => notices.push(msg), setOutput: (key, value) => { outputs[key] = value; } };
    const actions = {
        listArtifactsForRepo () {},
        getWorkflowRun: async params => ({ data: owners.find(o => o.id === params.run_id) }),
    };
    const github = {
        rest: { pulls: { get: async () => ({ data: pr }) }, actions },
        paginate: { async *iterator (method, { name }) {
            assert.equal(method, actions.listArtifactsForRepo);
            if (fail) throw Error('Actions unavailable');
            // Exercise pagination, including an empty page before a matching owner.
            yield { data: [] };
            for (const owner of owners.filter(o => o.name === name)) {
                yield { data: [{ name, workflow_run: { id: owner.id } }] };
            }
        } },
    };
    await reserve(github, context, core, { env }, () => ({ writeFileSync (f, body) { files[f] = body; } }));
    const name = outputs.standard || outputs.custom || outputs.smart;
    assert.equal(files[name ? '/mock/request.txt' : '/mock/skip-1.txt'], sha);
    return { ...run, name, outputs, notices, status: 'queued' };
}

test('serialize only PR reservations and gate every PR runner', () => {
    assert.match(gate.concurrency.group, /pull_request.number.*issue.number/);
    assert.equal(gate.concurrency.queue, 'max');
    assert.equal(gate['runs-on'], 'ubuntu-latest');
    for (const [name, job] of Object.entries(main)) {
        if (!job['runs-on']?.startsWith('self-hosted')) continue;
        const deps = [job.needs].flat();
        if (name.startsWith('CCTest-Nightly-')) assert.deepEqual(deps, ['Select-CCTest-Plan']);
        else {
            assert.ok(deps.includes('Reserve-PR-Tests'));
            const kind = name.endsWith('Custom') ? 'custom' : name.startsWith('CCTest-Smart-') ? 'smart' : 'standard';
            assert.ok(job.if.includes('needs.Reserve-PR-Tests.outputs.' + kind));
        }
    }
});

test('#1616 owns both platforms, #1617 points back to it even during a partial queue', async () => {
    const owner = await request(auto);
    assert.equal(owner.name, 'cctest-pr-531-' + head + '-PR-TEST');
    for (const status of ['queued', 'in_progress', 'waiting', 'pending']) {
        const second = await request(comment, { owners: [{ ...owner, status }] });
        assert.equal(second.name, undefined);
        assert.equal(second.outputs.duplicate, 'true');
        assert.ok(second.notices[0].includes(auto.id));
    }
    const first = await request(comment);
    assert.equal(first.name, owner.name);
    assert.equal((await request(auto, { owners: [first] })).outputs.duplicate, 'true');
});

test('a late check suppresses an overlapping request but a fresh comment can rerun any completed result', async () => {
    const end = { ...await request(auto), status: 'completed' };
    assert.equal((await request(comment, { owners: [end] })).outputs.duplicate, 'true');
    for (const conclusion of ['success', 'failure', 'cancelled']) {
        const owners = [{ ...end, conclusion }];
        assert.equal((await request({ ...comment, created_at: after }, { owners })).name, end.name);
        assert.equal((await request(comment, { owners, edited: after })).name, end.name);
    }
});

test('deduplicate identical plans, never suppress another PR, commit or plan', async () => {
    const owner = await request(auto);
    const owners = [owner];
    assert.equal((await request(comment, { owners, plan: 'PR-TEST' })).outputs.duplicate, 'true');
    for (const plan of ['PR-TEST-DEFERRED', 'SMOKE']) {
        const other = await request(comment, { owners, plan });
        assert.ok(other.name.endsWith('-' + plan));
        assert.equal((await request({ ...comment, id: comment.id + 1 }, { owners: [other], plan })).name, undefined);
    }
    assert.ok((await request(comment, { owners, number: 532 })).name);
    assert.ok((await request(comment, { owners, sha: next })).name);
    assert.ok((await request(comment, { owners: [{ ...owner, path: 'other.yml' }] })).name);
    assert.ok((await request(auto, { owners })).name);
});

test('unavailable Actions data and stale PR heads cannot dispatch', async () => {
    await assert.rejects(request(comment, { fail: true }), /Actions unavailable/);
    await assert.rejects(request(auto, { sha: next }), /revision changed/);
    const parse = compile(main['Win-RunTestCases'].steps.find(s => s.id === 'parse_pr'));
    const github = { rest: { pulls: { get: async () => ({ data: { head: { sha: next } } }) } } };
    await assert.rejects(parse(github, { issue: { number: 531 } }, {}, { env: { REQUEST_HEAD: head } }), /revision changed/);
});

test('skip only this attempt’s feedback, including stale TXT and smart selection artifacts', async () => {
    const legacy = compile(feedback['post-pr-comment'].steps.find(s => s.name === 'Set PR environment variable'));
    const smart = compile(feedback['summarize-smart'].steps.find(s => s.id === 'report'));
    const run = { run_attempt: 2, display_title: 'CCTest smart PR #531' };
    const context = { payload: { workflow_run: run } };
    const notices = [];
    const core = { notice: msg => notices.push(msg) };
    const mock = () => ({ existsSync: file => file.endsWith('/skip-2.txt') });
    for (const script of [legacy, smart]) await script({}, context, core, { env: { RUNNER_TEMP: '/mock' } }, mock);
    assert.equal(notices.length, 2);
    run.run_attempt = 3;
    let posted;
    await legacy({}, context, { exportVariable: (k, v) => { posted = [k, v]; } }, {},
        () => ({ ...mock(), readFileSync: () => '531' }));
    assert.deepEqual(posted, ['PR_NUMBER', 531]);
});
