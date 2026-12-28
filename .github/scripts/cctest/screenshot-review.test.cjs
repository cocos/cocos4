'use strict';

// node --test .github/scripts/cctest/screenshot-review.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const yaml = require('js-yaml');

// Run the actual shared github-script step with no credentials, network or filesystem writes.
const workflow = path.resolve(__dirname, '../../workflows/run_test_cases.yml');
const { jobs } = yaml.load(fs.readFileSync(workflow, 'utf8'));
const source = jobs['CCTest-Smart-Test'].steps.find(step => step.id === 'verify').with.script;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const verify = new AsyncFunction('core', 'process', 'fetch', 'require', source);
const root = 'https://cctest.cocos.org/autotest/';
const target = root + 'files/upload/master/PR-TEST/2/';
const id = '12345678-1111-2222-3333-0123456789ab';
const actual = root + 'jobImage/SMOKE/' + id + '/1/screenshot/';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const name = 'graphics-line-join.test.ts';
const files = ['GraphicsLineJoin_play_2.png', 'GraphicsLineJoin_play_10.png'];

async function replay (change = () => {}) {
    const identity = { platformIndex: 1, platformId: 'win', runnedResultId: '42' };
    const script = { ...identity, jobId: id, scriptName: name, classNames: 'GraphicsLineJoin', status: 'FAIL',
        scene: 'graphics-line-join', logErrorNum: 0, imgErrorNum: 2, targetJobPlatform: target,
        imageUrl: files.join(','), targetImageUrl: files.slice().reverse().join(',') };
    const platform = { ...identity, platformName: 'windows', status: 'FAIL', totalNum: 1,
        completeNum: 1, passNum: 0, failNum: 1, imgErrorNum: 2, logErrorNum: 0 };
    const job = { id, editorVersion: 'v4.0.0', planId: 'SMOKE', projectName: 'test-cases',
        planStamp: '111', createTime: '2026-12-21 06:33:30', status: 'FAIL', platforms: [platform] };
    const settings = { buildJsonPath: 'win.json', needScreenshot: target, tag: '01' };
    const definition = { scriptName: name, classNames: [script.classNames], difference: 99 };
    const config = { planId: job.planId, projectName: job.projectName, platforms: [{ ...identity, ...settings,
        platformName: platform.platformName, testScripts: [definition] }] };
    const selection = { mode: 'smoke', plan: job.planId, ref: job.editorVersion, index: '1',
        platformId: identity.platformId, selected: [name], rules: [name], settings,
        expected: [[name, script.classNames, definition.difference]] };
    const env = { JOB_ID: id, REPORTED_ID: id, STATUS: 'FAIL', OUTCOME: 'success', RUNNER_OS: 'Windows',
        REPORT: '| windows | PASS | PASS | FAIL |  | graphics-line-join |' };
    const responses = new Map();
    for (const prefix of [actual, target]) {
        for (const file of files) {
            responses.set(prefix + file, { bytes: Buffer.from(png), status: 200, headers: {
                'content-length': String(png.length), 'content-type': 'image/png',
                'last-modified': prefix === target ? 'Wed, 28 Jan 2026 06:39:16 GMT' : 'Sun, 20 Dec 2026 22:55:11 GMT',
            } });
        }
    }
    const last = responses.get(actual + files[1]);
    const baseline = responses.get(target + files[1]);
    change({ env, selection, script, job, platform, config, last, baseline });
    env.SELECTION = JSON.stringify(selection);
    const images = [];
    const fetch = async (url, options) => {
        if (url.startsWith(root + 'common/private/job/')) return Response.json({ code: 200, data: job });
        if (url.startsWith(root + 'planConfig/')) return Response.json(config);
        if (url.startsWith(root + 'engine/private/script_result/')) {
            return Response.json({ code: 200, data: { list: [script], total: 1 } });
        }
        images.push(url);
        assert.equal(options.redirect, 'error');
        assert.ok(options.signal instanceof AbortSignal);
        const response = responses.get(url);
        return new Response(response.bytes, response);
    };
    let report, status;
    const summary = { addHeading () {}, addRaw () { return this; }, addLink () {}, addCodeBlock () {}, write () {} };
    const core = { summary, info () {}, notice () {}, warning () {}, setOutput (key, value) { if (key === 'status') status = value; } };
    await verify(core, { env }, fetch, () => ({ writeFileSync (_, data) { report = JSON.parse(data); } }));
    assert.equal(status, report.status);
    return { report, images };
}

test('reordered identical pairs clear a screenshot-only failure and preserve the original verdict', async () => {
    const { report, images } = await replay();
    assert.equal(report.status, 'PASS');
    assert.equal(report.rawStatus, 'FAIL');
    assert.equal(report.stages[0].rawRun, 'FAIL');
    assert.equal(report.stages[0].run, 'PASS');
    assert.deepEqual(report.rows[0].falsePositives, [{ name, pairs: 2 }]);
    assert.deepEqual(report.rows[0].fail, []);
    assert.equal(report.rows[0].pass, 1);
    assert.deepEqual(images, files.flatMap(file => [actual + file, target + file]));
});

for (const [reason, change] of Object.entries({
    'one changed byte in the last pair': ({ last }) => { last.bytes[42] ^= 1; },
    'missing image': ({ last }) => { last.status = 404; },
    'two identical error pages': ({ last, baseline }) => { last.bytes.fill(0); baseline.bytes.fill(0); },
    'truncated response': ({ last }) => { last.bytes = last.bytes.subarray(0, -1); },
    'oversized response': ({ last }) => { last.headers['content-length'] = '10000000'; },
    'baseline replaced during the run': ({ last, baseline }) => { baseline.headers = last.headers; },
    'undated baseline': ({ baseline }) => { delete baseline.headers['last-modified']; },
})) {
    test('retain FAIL for ' + reason, async () => {
        const { report, images } = await replay(change);
        assert.equal(images.length, 4);
        assert.equal(report.status, 'FAIL');
        assert.equal(report.reportedFailure, true);
        assert.deepEqual(report.rows[0].fail, [name]);
        assert.equal(report.rows[0].falsePositives, undefined);
    });
}

for (const [reason, change] of Object.entries({
    'log errors': ({ script }) => { script.logErrorNum = 1; },
    'platform errors': ({ platform }) => { platform.logErrorNum = 1; },
    'unexpected image count': ({ platform }) => { platform.imgErrorNum = 3; },
    'no screenshot errors': ({ script, platform }) => { script.imgErrorNum = platform.imgErrorNum = 0; },
    'missing stage report': ({ env }) => { env.REPORT = ''; },
    'build failure': ({ env }) => { env.REPORT = env.REPORT.replace('PASS', 'FAIL'); },
    'boot failure': ({ env }) => { env.REPORT = env.REPORT.replace('PASS | PASS', 'PASS | FAIL'); },
    'crash': ({ env }) => { env.REPORT = env.REPORT.replace('|  |', '| crash |'); },
    'unexplained scene': ({ env }) => { env.REPORT = env.REPORT.replace('join', 'join,other'); },
    'missing target': ({ script }) => { script.targetImageUrl = files[0]; },
    'duplicate target': ({ script }) => { script.targetImageUrl = [files[0], files[0]].join(','); },
    'unrelated target': ({ script }) => { script.targetJobPlatform = target + 'other/'; },
    'unknown host': ({ script, config, selection }) => {
        config.platforms[0].needScreenshot = selection.settings.needScreenshot = script.targetJobPlatform = 'https://example.org/';
    },
    'unsafe path': ({ script }) => { script.targetImageUrl = script.imageUrl = 'GraphicsLineJoin_../a.png,' + files[1]; },
})) {
    test('do not download or clear failures with ' + reason, async () => {
        const { report, images } = await replay(change);
        assert.equal(report.status, 'FAIL');
        assert.deepEqual(images, []);
    });
}
