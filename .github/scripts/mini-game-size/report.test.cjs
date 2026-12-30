'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { report } = require('./report.cjs');

const sample = { mainBytes: 100, engineBytes: 50, totalBytes: 120 };

test('render all nine rows with signed deltas, including a real zero', () => {
    const base = { wechatgame: sample, 'bytedance-mini-game': sample, 'taobao-mini-game': sample };
    const head = { ...base, wechatgame: { mainBytes: 110, engineBytes: 40, totalBytes: 120 } };
    const text = report(base, head);
    assert.equal(text.match(/^\| (WeChat|Douyin|Taobao) \|/gm).length, 9);
    assert.match(text, /Main package \| 100 \| 110 \| ⚠️ \+10/);
    assert.match(text, /Engine \(cocos-js\) \| 50 \| 40 \| 👍 -10/);
    assert.match(text, /Total \| 120 \| 120 \| ✅ 0/);
    assert.doesNotMatch(text, /N\/A/);
});

test('missing or malformed data never becomes a zero or arbitrary comment text', () => {
    const base = { wechatgame: sample };
    for (const bad of [null, {}, { ...sample, engineBytes: -1 }, { ...sample, totalBytes: 1 },
        { ...sample, mainBytes: '@someone' }, { ...sample, mainBytes: 0 }]) {
        const text = report(base, { wechatgame: bad });
        assert.match(text, /WeChat \| Main package \| 100 \| N\/A \| N\/A/);
        assert.doesNotMatch(text, /@someone|✅|⚠️/);
    }
    assert.match(report(null, null, { reason: 'partial-pin' }), /Not measured.*MINIGAME_SIZE_CLI_URL/);
});

test('read both artifacts, preserving good platforms on partial failure', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'size-report-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const render = () => execFileSync(process.execPath, [path.join(__dirname, 'report.cjs'), root],
        { encoding: 'utf8', env: { ...process.env, MINIGAME_JOB: 'success' } });
    for (const target of ['base', 'head']) {
        const dir = path.join(root, 'mini-game-size-' + target);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'sizes.json'), JSON.stringify({ 'taobao-mini-game': sample }));
    }
    assert.match(render(), /Taobao \| Total \| 120 \| 120 \| ✅ 0/);
    fs.writeFileSync(path.join(root, 'mini-game-size-base/sizes.json'), '{');
    assert.match(render(), /Taobao \| Total \| N\/A \| 120 \| N\/A/);
});
