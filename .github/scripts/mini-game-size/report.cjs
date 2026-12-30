'use strict';

const fs = require('node:fs');
const path = require('node:path');

const games = {
    'wechatgame': 'WeChat',
    'bytedance-mini-game': 'Douyin',
    'taobao-mini-game': 'Taobao',
};
const metrics = { mainBytes: 'Main package', engineBytes: 'Engine (cocos-js)', totalBytes: 'Total' };

function readSizes (dir, target) {
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, 'mini-game-size-' + target, 'sizes.json'), 'utf8'));
    } catch {
        return null;
    }
}

function valid (record) {
    return Object.keys(metrics).every(k => Number.isSafeInteger(record?.[k]) && record[k] > 0)
        && record.mainBytes <= record.totalBytes && record.engineBytes <= record.totalBytes;
}

function report (base, head, configured = true) {
    const lines = ['### Mini-game packages · Empty 2D (WASM)'];
    if (!configured) {
        return lines.concat('', 'Not measured. Configure `MINIGAME_SIZE_CLI_URL` and `MINIGAME_SIZE_CLI_SHA256` to enable all three platforms.').join('\n');
    }

    lines.push('', '| Platform | Metric (bytes) | Before | After | Diff |', '|:--|:--|--:|--:|--:|');
    let missing = false;
    for (const [platform, name] of Object.entries(games)) {
        const before = valid(base?.[platform]) ? base[platform] : null;
        const after = valid(head?.[platform]) ? head[platform] : null;
        for (const [key, label] of Object.entries(metrics)) {
            let diff = 'N/A';
            if (before && after) {
                const delta = after[key] - before[key];
                diff = delta > 0 ? '⚠️ +' + delta : delta < 0 ? '👍 ' + delta : '✅ 0';
            } else {
                missing = true;
            }
            lines.push(`| ${name} | ${label} | ${before?.[key] ?? 'N/A'} | ${after?.[key] ?? 'N/A'} | ${diff} |`);
        }
    }
    lines.push('', 'Local file sizes before platform packaging. Total includes the main package and subpackages. Engine files are already counted.');
    if (missing) lines.push('', 'N/A means the build or measurement was unavailable. See the mini-game size jobs for details.');
    return lines.join('\n');
}

if (require.main === module) {
    const dir = process.argv[2];
    console.log(report(readSizes(dir, 'base'), readSizes(dir, 'head'), process.env.MINIGAME_JOB !== 'skipped'));
}

module.exports = { report };
