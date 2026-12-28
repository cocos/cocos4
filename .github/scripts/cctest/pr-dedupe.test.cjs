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
const compile = step => new AsyncFunction('github', 'context', 'core', 'process', 'require', 'exec', 'fetch', step.with.script);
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
const b1 = { sha: '1'.repeat(40), ref: 'v4.0.0', repo: { id: 1 } };
const b2 = { ...b1, sha: '2'.repeat(40) };
const retargeted = { ...b1, ref: 'release/v4' };
const t1 = '3'.repeat(40), t2 = '4'.repeat(40);
const smoke = {
    mode: 'smoke', targets: ['windows'], index: '1', platformId: 'win',
    expected: [['camera.test.ts', 'Camera', 0.01], ['camera-layout.test.ts', 'Layout', 0.02]],
    settings: { buildJsonPath: 'win.json', needScreenshot: 'baseline', tag: 'release' },
};

function projectGit (ref, revision) {
    return { async getExecOutput (command, args) {
        assert.equal(command, 'git');
        assert.deepEqual(args, ['ls-remote', '--exit-code', 'https://github.com/cocos/cocos-test-projects.git', 'refs/heads/' + ref]);
        return { stdout: revision + '\trefs/heads/' + ref + '\n' };
    } };
}

async function request (run, { owners = [], number = 531, sha = head, edited, plan, fail = false,
    base = b1, selected = base, beforePublish = base, testSha = t1, inputs = {},
    headRepoId = 1, changes = {}, outputs = {}, files = {} } = {}) {
    const pr = { number, state: 'open', head: { sha, repo: { id: headRepoId } }, base };
    let prReads = 0;
    const attempt = run.run_attempt || 1;
    const payload = run.event === 'pull_request'
        ? { pull_request: { head: { sha: run.head_sha }, updated_at: run.created_at } }
        : { comment: { created_at: run.created_at, updated_at: edited } };
    const context = { repo: { owner: 'cocos', repo: 'cocos4' }, issue: { number }, runId: run.id,
        eventName: run.event, payload };
    const config = plan === 'PR-TEST' ? { mode: 'full', targets: ['windows', 'macos'], index: '1,3,5' } : smoke;
    const env = { STANDARD: String(!plan), CUSTOM: String(plan === 'PR-TEST-DEFERRED'),
        SELECTION: plan && plan !== 'PR-TEST-DEFERRED'
            ? JSON.stringify({ pr: number, headRepoId, head: sha, base: selected.sha, ref: selected.ref,
                plan, testSha, ...config, ...inputs }) : '',
        GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'cocos/cocos4',
        GITHUB_RUN_ATTEMPT: String(attempt), RUNNER_TEMP: '/mock' };
    const notices = [], reads = [];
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
        rest: { pulls: { get: async () => ({ data: ++prReads === 1 ? pr : { ...pr, base: beforePublish, ...changes } }) }, actions },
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
    await reserve(github, context, core, { env }, id => {
        if (id === 'node:crypto') return require(id);
        assert.equal(id, 'node:fs');
        return { writeFileSync (f, body) { files[f] = body; } };
    }, env.SELECTION ? undefined : projectGit(base.ref, testSha));
    const name = outputs.standard || outputs.custom || outputs.smart;
    assert.equal(outputs.attempt, String(attempt));
    assert.equal(outputs.base, base.sha);
    assert.equal(outputs.ref, base.ref);
    assert.equal(files['/mock/' + (name ? 'reserved-' : 'skip-') + attempt + '.txt'], sha);
    return { ...run, run_attempt: attempt, name, outputs, notices, reads, status: 'queued' };
}

test('only checked CCTest labels in the PR body request automatic tests', () => {
    const evaluate = new Function('github', 'needs', 'cancelled', 'contains',
        'return (' + gate.if.replace(/needs\.([\w-]+)/g, 'needs["$1"]') + ')');
    const contains = (text, value) => (text ?? '').toLowerCase().includes(value.toLowerCase());
    const accepts = (body, eventName = 'pull_request') => evaluate({
        event_name: eventName,
        event: eventName === 'pull_request' ? { pull_request: { body } } : { issue: { pull_request: {} }, comment: { body } },
    }, { 'Select-CCTest-Plan': { result: 'skipped' } }, () => false, contains);

    for (const label of ['needs automatic test cases check.', 'Needs automatic test case checks.']) {
        assert.equal(accepts('* [x] ' + label), true, label);
        assert.equal(accepts('- [X] ' + label), true, label);
        assert.equal(accepts('* [ ] ' + label), false);
        assert.equal(accepts(label), false);
        assert.equal(accepts('* [x] ' + label, 'issue_comment'), false);
    }
    assert.equal(accepts('* [x] Needs automatic test case review.'), false);
    assert.equal(accepts('* [x] Does not change runtime code or build configuration.'), false);
    assert.equal(accepts(null), false);
});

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
    assert.match(owner.outputs.index, /^cctest-pr-531-[a-f0-9]{40}-[a-f0-9]{64}\.txt$/);
    assert.equal(owner.name, owner.outputs.index.slice(0, -4) + '-PR-TEST.1');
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

test('smart full and smoke selections pin test-projects before reserving devices', async () => {
    const select = compile(main['Select-CCTest-Plan'].steps.find(s => s.id === 'select'));
    const pr = { number: 531, state: 'open', changed_files: 1, user: { login: 'author' },
        head: { sha: head, repo: { id: 1 } }, base: { ...b1, repo: { id: 1 } } };
    const context = { issue: { number: pr.number }, eventName: 'issue_comment', payload: {
        action: 'created', issue: { pull_request: {} }, comment: { body: '@cocos-robot cctest', user: { login: 'reviewer' } },
    } };
    const github = {
        rest: { pulls: { get: async () => ({ data: pr }) },
            repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: 'write' } }) } },
        paginate: async () => [{ filename: 'cocos/scene/camera.ts' }],
    };
    const config = platformId => async url => {
        const planId = url.split('/').at(-2);
        const testScripts = smoke.expected.map(([scriptName, cls, difference]) => ({ scriptName, classNames: [cls], difference }));
        if (planId === 'PR-TEST') testScripts.push({ scriptName: 'other.test.ts', classNames: ['Other'], difference: 0 });
        const platform = { platformName: 'windows', platformId, platformIndex: 1, testScripts, ...smoke.settings };
        return { ok: true, json: async () => ({ planId, projectName: 'test-cases', platforms: [platform] }) };
    };
    for (const [plans, platformId, mode] of [
        [[], 'win', 'full'], [['SMOKE'], 'win', 'smoke'], [['SMOKE'], undefined, 'full'],
    ]) {
        const outputs = {};
        const core = { info () {}, setOutput: (key, value) => { outputs[key] = value; },
            summary: { addHeading () { return this; }, addList () {}, write () {} } };
        const env = { PLANS: JSON.stringify(plans), RUNNER_TEMP: '/mock' };
        await select(github, context, core, { env }, () => ({ writeFileSync () {} }), projectGit(b1.ref, t2), config(platformId));
        const selection = JSON.parse(outputs.selection);
        assert.equal(selection.mode, mode);
        assert.equal(selection.testSha, t2);
        const reserved = await request(comment, { plan: selection.plan, inputs: selection });
        assert.equal(reserved.outputs.test_sha, t2);
    }
});

test('a new test-projects revision runs once across standard, smart and custom requests', async () => {
    const second = { ...comment, id: comment.id + 1 };
    const third = { ...comment, id: comment.id + 2 };
    for (const plan of [undefined, 'PR-TEST', 'PR-TEST-DEFERRED', 'SMOKE']) {
        const owner = await request(comment, { plan, testSha: t1 });
        const fresh = await request(second, { plan, testSha: t2, owners: [owner] });
        assert.ok(fresh.name, plan || 'standard');
        assert.equal(fresh.outputs.test_sha, t2);
        const repeat = await request(third, { plan, testSha: t2, owners: [owner, fresh] });
        assert.equal(repeat.outputs.duplicate, 'true');
        assert.deepEqual(repeat.reads, [[second.id, 1]]);
    }
    const legacy = await request(auto, { testSha: t1 });
    const smart = await request(second, { plan: 'PR-TEST', testSha: t2, owners: [legacy] });
    assert.ok(smart.outputs.smart);
    assert.equal((await request(third, { testSha: t2, owners: [smart] })).outputs.duplicate, 'true');
    assert.ok((await request(third, { testSha: t1, owners: [smart] })).outputs.standard);
});

test('smoke reservations compare the executed platform, scripts and settings, not recommendation metadata', async () => {
    const owner = await request(comment, { plan: 'SMOKE' });
    const again = inputs => request({ ...comment, id: comment.id + 1 }, { owners: [owner], plan: 'SMOKE', inputs });
    const [camera, layout] = smoke.expected;
    const { buildJsonPath, needScreenshot, tag } = smoke.settings;
    const same = await again({ expected: [layout, camera], settings: { tag, needScreenshot, buildJsonPath },
        aiStatus: 'fallback', reason: 'different recommendation' });
    assert.equal(same.outputs.duplicate, 'true');
    for (const change of [
        { index: '2' }, { platformId: 'other' },
        { expected: [...smoke.expected, ['sprite.test.ts', 'Sprite', 0]] },
        { expected: [['new.test.ts', 'Camera', 0.01], layout] },
        { expected: [['camera.test.ts', 'Other', 0.01], layout] },
        { expected: [['camera.test.ts', 'Camera', 0.03], layout] },
        ...Object.keys(smoke.settings).map(key => ({ settings: { ...smoke.settings, [key]: 'changed' } })),
    ]) {
        assert.ok((await again(change)).outputs.smart, JSON.stringify(change));
    }
});

test('missing or malformed test-projects revisions cannot reserve device jobs', async () => {
    for (const plan of [undefined, 'PR-TEST-DEFERRED', 'PR-TEST', 'SMOKE']) {
        for (const testSha of ['', 'refs/heads/main']) {
            await assert.rejects(request(comment, { plan, testSha }), /Invalid test project revision/);
        }
    }
});

test('a queued H+B1 admits H+B2 once, including across automatic and smart full requests', async () => {
    for (const plan of ['PR-TEST', 'SMOKE', undefined, 'PR-TEST-DEFERRED']) {
        const queued = await request(comment, { plan, base: b1 });
        const second = { ...comment, id: comment.id + 1 };
        const fresh = await request(second, { plan, base: b2, owners: [queued] });
        assert.ok(fresh.name);
        assert.notEqual(fresh.name, queued.name);
        assert.notEqual(fresh.outputs.index, queued.outputs.index);
        const owners = [queued, fresh];
        const repeat = await request({ ...second, id: second.id + 1 }, { plan, base: b2, owners });
        assert.equal(repeat.outputs.duplicate, 'true');
        assert.deepEqual(repeat.reads, [[second.id, 1]]);
        const other = await request(second, { plan, base: retargeted, owners: [queued] });
        assert.ok(other.name, 'retargeting a PR at the same SHA changes the scheduler branch');
        assert.ok(!other.name.includes('/'));
    }
    const queued = await request(auto, { base: b1 });
    const smart = await request(comment, { plan: 'PR-TEST', base: b2, owners: [queued] });
    assert.ok(smart.outputs.smart);
    assert.equal((await request(auto, { base: b2, owners: [smart] })).outputs.duplicate, 'true');
});

test('reject a stale smart selection or a target change during reservation', async () => {
    for (const target of [b2, retargeted]) {
        await assert.rejects(request(comment, { plan: 'PR-TEST', base: target, selected: b1 }), /changed before/);
        for (const plan of ['PR-TEST', undefined, 'PR-TEST-DEFERRED']) {
            await assert.rejects(request(comment, { plan, beforePublish: target }), /changed during/);
        }
    }
});

test('all six PR jobs fetch the pinned test-projects revision without a moving branch fallback', () => {
    assert.equal(gate.outputs.test_sha, '${{ steps.reserve.outputs.test_sha }}');
    let checked = 0;
    for (const [name, job] of Object.entries(main)) {
        if (![job.needs].flat().includes('Reserve-PR-Tests')) continue;
        const step = job.steps.find(s => s.name === 'Checkout test-projects');
        assert.equal(step.env.PINNED_TEST_SHA, name.startsWith('CCTest-Smart-')
            ? '${{ fromJSON(env.SELECTION).testSha }}' : '${{ needs.Reserve-PR-Tests.outputs.test_sha }}');
        assert.ok(step.run.includes('fetch --no-tags origin "$PINNED_TEST_SHA"'));
        assert.ok(step.run.includes('test "$TEST_PROJECTS_SHA" = "$PINNED_TEST_SHA"'));
        assert.ok(!step.run.includes('refs/heads/'));
        checked++;
    }
    assert.equal(checked, 6);
});

test('all six PR jobs reject a moved base while queued and check out the admitted SHA', async () => {
    const context = { issue: { number: 531 }, payload: { comment: { created_at: comment.created_at, user: { login: 'user' } } } };
    const pr = { number: 531, state: 'open', updated_at: after, user: { login: 'author' },
        head: { sha: head, repo: { id: 1 } }, base: { ...b1, repo: { id: 1 } } };
    const github = { rest: { pulls: { get: async () => ({ data: pr }) },
        repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: 'write' } }) } } };
    const env = { REQUEST_HEAD: head, REQUEST_BASE: b1.sha, REQUEST_REF: b1.ref, REQUEST_ATTEMPT: '1', GITHUB_RUN_ATTEMPT: '1',
        SELECTION: JSON.stringify({ pr: 531, head, headRepoId: 1, base: b1.sha, ref: b1.ref }) };
    let checked = 0;
    for (const [name, job] of Object.entries(main)) {
        if (![job.needs].flat().includes('Reserve-PR-Tests')) continue;
        const smart = name.startsWith('CCTest-Smart-');
        const check = job.steps.find(s => s.id === 'parse_pr' || s.name === 'Check the requested PR revision');
        const checkout = job.steps.find(s => s.uses === 'actions/checkout@v4');
        const merge = job.steps.find(s => s.env?.HEAD_SHA);
        const outputs = {};
        const core = { setOutput: (key, value) => { outputs[key] = value; } };
        const validate = compile(check);
        for (const base of [b2, retargeted]) {
            Object.assign(pr.base, base);
            await assert.rejects(validate(github, context, core, { env }), /changed while waiting/);
        }
        Object.assign(pr.base, b1);
        await validate(github, context, core, { env });
        if (!smart) {
            assert.equal(check.env.REQUEST_BASE, '${{ needs.Reserve-PR-Tests.outputs.base }}');
            assert.equal(check.env.REQUEST_REF, '${{ needs.Reserve-PR-Tests.outputs.ref }}');
            assert.equal(outputs.pr_base_sha, b1.sha);
            assert.equal(outputs.pr_base_ref, b1.ref);
        }
        assert.equal(checkout.with.ref, smart ? '${{ fromJSON(env.SELECTION).base }}' : '${{ steps.parse_pr.outputs.pr_base_sha }}');
        assert.equal(merge.env.BASE_SHA, checkout.with.ref);
        assert.equal(merge.env.HEAD_SHA, smart ? '${{ fromJSON(env.SELECTION).head }}' : '${{ steps.parse_pr.outputs.pr_head_sha }}');
        assert.equal(merge.run, main['Win-RunTestCases'].steps.find(s => s.env?.HEAD_SHA).run);
        checked++;
    }
    assert.equal(checked, 6);
});

test('the shared merge script uses the reserved base even after the target branch advances', t => {
    const { execFileSync } = require('node:child_process');
    const cwd = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cctest-pr-merge-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', PR_NUMBER: '531' };
    const run = (bin, ...args) => execFileSync(bin, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
    const git = (...args) => run('git', ...args);
    git('init', '-q', '-b', 'target');
    git('config', 'user.name', 'CCTest');
    git('config', 'user.email', 'cctest@example.invalid');
    git('remote', 'add', 'origin', '.');
    git('commit', '-qm', 'common', '--allow-empty');
    git('switch', '-qc', 'topic');
    fs.writeFileSync(path.join(cwd, 'feature'), 'PR');
    git('add', 'feature');
    git('commit', '-qm', 'feature');
    env.HEAD_SHA = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/pull/531/head', env.HEAD_SHA);
    git('switch', '-q', 'target');
    fs.writeFileSync(path.join(cwd, 'engine'), 'B1');
    git('add', 'engine');
    git('commit', '-qm', 'reserved');
    env.BASE_SHA = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(cwd, 'engine'), 'B2');
    git('commit', '-qam', 'advanced');
    const script = main['Win-RunTestCases'].steps.find(s => s.env?.HEAD_SHA).run;
    const merge = () => run('bash', '-c', script);
    assert.throws(merge, err => err.status === 1 && err.stdout.includes('reserved base'));
    git('checkout', '-q', '--detach', env.BASE_SHA);
    merge();
    assert.equal(git('show', '-s', '--format=%P'), env.BASE_SHA + ' ' + env.HEAD_SHA);
    assert.equal(git('show', 'HEAD:engine'), 'B1');
    git('checkout', '-q', '--detach', env.BASE_SHA);
    git('update-ref', 'refs/pull/531/head', 'target');
    assert.throws(merge, err => err.status === 1 && err.stdout.includes('PR head changed'));
    assert.equal(git('rev-parse', 'HEAD'), env.BASE_SHA);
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

test('rerunning Reserve with a previous fork selection leaves the plan free for a fresh command', async () => {
    const headRepoId = 2;
    const fresh = { ...comment, id: comment.id + 1, created_at: after };
    for (const plan of ['PR-TEST', 'SMOKE']) {
        const first = await request(comment, { headRepoId, plan });
        assert.ok(first.outputs.smart);
        const owners = [{ ...first, status: 'completed', updated_at: auto.updated_at }];
        const outputs = {}, files = {};
        await assert.rejects(request({ ...comment, run_attempt: 2 }, { headRepoId, plan, owners, outputs, files }),
            /fork.*fresh/i);
        assert.deepEqual(outputs, {}, 'no plan or lookup index may be published');
        assert.deepEqual(files, {}, 'no reservation or duplicate marker');

        const nextSmart = await request(fresh, { headRepoId, plan, owners });
        assert.ok(nextSmart.outputs.smart);
        const duplicate = await request({ ...fresh, id: fresh.id + 1 }, { headRepoId, plan, owners: [nextSmart] });
        assert.equal(duplicate.outputs.duplicate, 'true');
        if (plan === 'PR-TEST') assert.ok((await request(fresh, { headRepoId, owners })).outputs.standard);
    }
});

test('a stale smart source or closed PR cannot publish a reservation even at the same SHA', async () => {
    const plan = 'PR-TEST';
    await assert.rejects(request(comment, { plan, inputs: { headRepoId: 2 } }), /PR source changed/);
    for (const changes of [{ state: 'closed' }, { head: { sha: head, repo: { id: 2 } } }]) {
        const outputs = {}, files = {};
        await assert.rejects(request(comment, { plan, changes, outputs, files }), /PR source changed/);
        assert.equal(outputs.smart, undefined);
        assert.equal(outputs.index, undefined);
        assert.deepEqual(files, {});
    }
});

test('fork rerun guard preserves same-repository smart and legacy fork reruns', async () => {
    const retry = { ...comment, run_attempt: 2 };
    for (const plan of ['PR-TEST', 'SMOKE']) assert.ok((await request(retry, { plan })).outputs.smart);
    assert.ok((await request(retry, { headRepoId: 2 })).outputs.standard);
    assert.ok((await request(retry, { headRepoId: 2, plan: 'PR-TEST-DEFERRED' })).outputs.custom);
    assert.ok((await request({ ...auto, run_attempt: 2 }, { headRepoId: 2 })).outputs.standard);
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
