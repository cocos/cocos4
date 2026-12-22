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
    const attempt = run.run_attempt || 1;
    const payload = run.event === 'pull_request'
        ? { pull_request: { head: { sha: run.head_sha }, updated_at: run.created_at } }
        : { comment: { created_at: run.created_at, updated_at: edited } };
    const context = { repo: { owner: 'cocos', repo: 'cocos4' }, issue: { number }, runId: run.id,
        eventName: run.event, payload };
    const env = { STANDARD: String(!plan), CUSTOM: String(plan === 'PR-TEST-DEFERRED'),
        SELECTION: plan && plan !== 'PR-TEST-DEFERRED' ? JSON.stringify({ pr: number, head: sha, plan }) : '',
        GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'cocos/cocos4',
        GITHUB_RUN_ATTEMPT: String(attempt), RUNNER_TEMP: '/mock' };
    const outputs = {}, files = {}, notices = [], reads = [];
    const summary = { addRaw () { return this; }, addLink () { return this; }, addEOL () {}, write () {} };
    const core = { summary, notice: msg => notices.push(msg), setOutput: (key, value) => { outputs[key] = value; } };
    const actions = {
        listArtifactsForRepo () {},
        listWorkflowRunArtifacts () {},
        async getWorkflowRunAttempt ({ run_id, attempt_number }) {
            reads.push([run_id, attempt_number]);
            const data = owners.find(o => o.id === run_id && o.run_attempt === attempt_number);
            assert.ok(data, 'No reservation for this attempt');
            return { data };
        },
    };
    const github = {
        rest: { pulls: { get: async () => ({ data: pr }) }, actions },
        paginate: { async *iterator (method, { name, run_id }) {
            if (fail) throw Error('Actions unavailable');
            // Exercise pagination, including an empty page before a matching owner.
            yield { data: [] };
            if (method === actions.listArtifactsForRepo) {
                const ids = new Set(owners.filter(o => o.outputs.index === name).map(o => o.id));
                for (const id of ids) yield { data: [{ name, workflow_run: { id } }] };
            } else {
                assert.equal(method, actions.listWorkflowRunArtifacts);
                for (const o of owners.filter(o => o.id === run_id && o.name)) {
                    yield { data: [{ name: o.name, expired: o.expired }] };
                }
            }
        } },
    };
    await reserve(github, context, core, { env }, () => ({ writeFileSync (f, body) { files[f] = body; } }));
    const name = outputs.standard || outputs.custom || outputs.smart;
    assert.equal(outputs.attempt, String(attempt));
    assert.equal(files['/mock/' + (name ? 'reserved-' : 'skip-') + attempt + '.txt'], sha);
    return { ...run, run_attempt: attempt, name, outputs, notices, reads, status: 'queued' };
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
    assert.equal(owner.outputs.index, 'cctest-pr-531-' + head + '.txt');
    assert.equal(owner.name, 'cctest-pr-531-' + head + '-PR-TEST.1');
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
        assert.ok(other.name.endsWith('-' + plan + '.1'));
        assert.equal((await request({ ...comment, id: comment.id + 1 }, { owners: [other], plan })).name, undefined);
    }
    assert.ok((await request(comment, { owners, number: 532 })).name);
    assert.ok((await request(comment, { owners, sha: next })).name);
    assert.ok((await request(comment, { owners: [{ ...owner, path: 'other.yml' }] })).name);
    assert.ok((await request(auto, { owners })).name);
});

test('reruns replace only the lookup index and preserve plan markers for earlier attempts', () => {
    const uploads = gate.steps.filter(s => s.uses.startsWith('actions/upload-artifact'));
    const index = uploads.find(s => s.with.name === '${{ steps.reserve.outputs.index }}');
    assert.equal(index.with.overwrite, true);
    const markers = uploads.filter(s => /outputs\.(standard|smart|custom)/.test(s.with.name));
    assert.equal(markers.length, 2);
    for (const step of markers) {
        assert.ok(uploads.indexOf(step) < uploads.indexOf(index));
        assert.ok(!step.with.overwrite);
        assert.equal(step.with.path, index.with.path);
    }
    assert.equal(index.with.path, '${{ runner.temp }}/reserved-${{ github.run_attempt }}.txt');
});

test('a failed-job rerun cannot reuse a previous reservation on any of the six PR jobs', async () => {
    assert.equal(gate.outputs.attempt, '${{ steps.reserve.outputs.attempt }}');
    let checked = 0;
    for (const [name, job] of Object.entries(main)) {
        if (![job.needs].flat().includes('Reserve-PR-Tests')) continue;
        const smart = name.startsWith('CCTest-Smart-');
        const plan = smart ? 'PR-TEST' : name.endsWith('Custom') ? 'PR-TEST-DEFERRED' : undefined;
        const a = await request(comment, { plan });
        const b = await request({ ...comment, id: comment.id + 1, created_at: after }, { plan,
            owners: [{ ...a, status: 'completed', conclusion: 'failure', updated_at: auto.updated_at }] });
        assert.ok(b.name);
        const rerun = { ...comment, run_attempt: 2 };
        const retry = await request(rerun, { plan, owners: [b] });
        assert.equal(retry.outputs.duplicate, 'true', 'rerunning the reservation must detect B');

        // A partial rerun retains the successful upstream outputs of attempt 1.
        const evaluate = new Function('github', 'needs', 'cancelled',
            'return (' + job.if.replace(/needs\.([\w-]+)/g, 'needs["$1"]') + ')');
        const eligible = outputs => evaluate({ run_attempt: '2', event_name: 'issue_comment' }, {
            'Reserve-PR-Tests': { result: 'success', outputs: { standard: '', smart: '', custom: '', ...outputs } },
            'Select-CCTest-Plan': { outputs: { mode: 'full', windows: 'true', macos: 'true' } },
        }, () => false);
        assert.equal(eligible(a.outputs), false, name);
        assert.equal(eligible(retry.outputs), false, name);
        const fresh = await request(rerun, { plan, owners: [{ ...b, status: 'completed' }] });
        assert.equal(eligible(fresh.outputs), true, name);
        const step = job.steps.find(s => s.id === 'parse_pr' || s.name === 'Check the requested PR revision');
        assert.equal((smart ? job : step).env.REQUEST_ATTEMPT, '${{ needs.Reserve-PR-Tests.outputs.attempt }}');
        for (const REQUEST_ATTEMPT of ['1', '']) {
            const env = { REQUEST_ATTEMPT, GITHUB_RUN_ATTEMPT: '2' };
            await assert.rejects(compile(step)({}, {}, {}, { env }), /Stale CCTest reservation.*fresh/);
        }
        checked++;
    }
    assert.equal(checked, 6);
});

test('a full-to-smoke rerun blocks only smoke while the first attempt is complete', async () => {
    const full = { ...await request(comment, { plan: 'PR-TEST' }), status: 'completed', updated_at: auto.updated_at };
    const smoke = await request({ ...comment, run_attempt: 2 }, { plan: 'SMOKE', owners: [full] });
    const owners = [full, { ...smoke, status: 'in_progress' }];
    const fresh = { ...comment, id: comment.id + 1, created_at: after };
    const regular = await request(fresh, { owners });
    assert.equal(regular.outputs.standard, full.name);
    assert.deepEqual(regular.reads, [[comment.id, 1]]);
    const duplicate = await request(fresh, { owners, plan: 'SMOKE' });
    assert.equal(duplicate.outputs.duplicate, 'true');
    assert.deepEqual(duplicate.reads, [[comment.id, 2]]);
    assert.match(duplicate.notices[0], /\/attempts\/2$/);
});

test('a delayed comment matches only the time window of the attempt that ran its plan', async () => {
    const first = { ...await request(auto), status: 'completed' };
    const second = { ...await request({ ...auto, run_attempt: 2 }), status: 'completed',
        run_started_at: '2026-12-22T06:00:00Z', updated_at: '2026-12-22T07:00:00Z' };
    const check = created_at => request({ ...comment, created_at }, { owners: [first, second] });
    assert.ok((await check(after)).name, 'between attempts');
    assert.match((await check(second.run_started_at)).notices[0], /\/attempts\/2$/);
    assert.ok((await check(second.updated_at)).name, 'after the rerun');
    assert.match((await check(comment.created_at)).notices[0], /\/attempts\/1$/);
});

test('expired or malformed attempt markers cannot reserve a plan', async () => {
    const owner = await request(auto);
    const owners = [{ ...owner, expired: true }, { ...owner, name: owner.name + '.txt' },
        { ...owner, name: owner.name.slice(0, -1) + '0' }];
    const fresh = await request(comment, { owners });
    assert.ok(fresh.name);
    assert.deepEqual(fresh.reads, []);
});

test('unavailable Actions data and stale PR heads cannot dispatch', async () => {
    await assert.rejects(request(comment, { fail: true }), /Actions unavailable/);
    await assert.rejects(request(auto, { sha: next }), /revision changed/);
    const parse = compile(main['Win-RunTestCases'].steps.find(s => s.id === 'parse_pr'));
    const github = { rest: { pulls: { get: async () => ({ data: { head: { sha: next } } }) } } };
    const env = { REQUEST_HEAD: head, REQUEST_ATTEMPT: '1', GITHUB_RUN_ATTEMPT: '1' };
    await assert.rejects(parse(github, { issue: { number: 531 } }, {}, { env }), /revision changed/);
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
    const report = { notice: msg => notices.push(msg), exportVariable: (k, v) => { posted = [k, v]; } };
    await legacy({}, context, report, {}, () => ({ ...mock(), readFileSync: () => '531' }));
    assert.equal(posted, undefined);
    assert.match(notices.at(-1), /Reserve-PR-Tests/);
    await smart({}, context, report, { env: { RUNNER_TEMP: '/mock' } }, mock);
    assert.match(notices.at(-1), /fresh CCTest command/);
    await legacy({}, context, report, {},
        () => ({ existsSync: file => file.endsWith('/reserved-3.txt'), readFileSync: () => '531' }));
    assert.deepEqual(posted, ['PR_NUMBER', 531]);
});
