'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { report, readSizes } = require('./report.cjs');

const sample = { mainBytes: 100, engineBytes: 50, totalBytes: 120 };

test('default to three WeChat rows with signed deltas, including a real zero', () => {
    const base = { wechatgame: sample, 'bytedance-mini-game': sample, 'taobao-mini-game': sample };
    const head = { ...base, wechatgame: { mainBytes: 110, engineBytes: 40, totalBytes: 120 } };
    const text = report(base, head);
    assert.equal(text.match(/^\| WeChat \|/gm).length, 3);
    assert.doesNotMatch(text, /Douyin|Taobao/);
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

test('report only the requested platform and never substitute data from another platform', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'size-report-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const render = platform => execFileSync(process.execPath, [path.join(__dirname, 'report.cjs'), root], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, MINIGAME_JOB: 'success', MINIGAME_CLI_REASON: '', MINIGAME_PLATFORM: platform },
    });
    for (const target of ['base', 'head']) {
        const dir = path.join(root, 'mini-game-size-' + target);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'sizes.json'), JSON.stringify({
            'taobao-mini-game': sample, 'bytedance-mini-game': { ...sample, totalBytes: 140 },
        }));
    }
    const douyin = render('douyin');
    assert.equal(douyin.trim(), report(readSizes(root, 'base'), readSizes(root, 'head'), {}, 'douyin'));
    assert.match(douyin, /Douyin \| Total \| 140 \| 140 \| ✅ 0/);
    assert.doesNotMatch(douyin, /Taobao|WeChat|N\/A/);
    const taobao = render('taobao');
    assert.match(taobao, /Taobao \| Total \| 120 \| 120 \| ✅ 0/);
    assert.doesNotMatch(taobao, /Douyin|WeChat|N\/A/);
    assert.match(render(), /WeChat \| Total \| N\/A \| N\/A \| N\/A/);
    assert.throws(() => render('__proto__'), /MINIGAME_PLATFORM/);
    fs.writeFileSync(path.join(root, 'mini-game-size-base/sizes.json'), '{');
    assert.match(render('taobao'), /Taobao \| Total \| N\/A \| 120 \| N\/A/);
});
