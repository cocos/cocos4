'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validVersion } = require('./resolve-cli.cjs');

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

const reasons = {
    'partial-pin': 'Set both `MINIGAME_SIZE_CLI_URL` and `MINIGAME_SIZE_CLI_SHA256` or clear both for automatic selection.',
    'invalid-pin': 'The manual CLI URL or SHA-256 is invalid.',
    'manifest-unavailable': 'Could not download `latest-win.json` from the Cocos CDN.',
    'invalid-manifest': 'The Windows Node CLI release in `latest-win.json` failed validation.',
};

function report (base, head, cli = {}) {
    const lines = ['### Mini-game packages · Empty 2D (WASM)'];
    if (cli.reason || cli.skipped) {
        const reason = Object.hasOwn(reasons, cli.reason) ? reasons[cli.reason] : 'The CLI selection or build job was skipped.';
        return lines.concat('', 'Not measured. ' + reason).join('\n');
    }
    if (cli.source === 'manifest' || cli.source === 'manual') {
        const source = cli.source === 'manifest' ? '`latest-win.json`' : 'manual pin';
        const version = validVersion(cli.version) ? ' `' + cli.version + '`' : '';
        const build = /^\d{12}$/.test(cli.build) ? ', build `' + cli.build + '`' : '';
        const digest = /^[\da-f]{64}$/.test(cli.sha256) ? ', SHA-256 `' + cli.sha256.slice(0, 12) + '…`' : '';
        lines.push('', 'Windows Node CLI' + version + ' (' + source + build + digest + ')');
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
    console.log(report(readSizes(dir, 'base'), readSizes(dir, 'head'), {
        skipped: process.env.MINIGAME_JOB === 'skipped',
        reason: process.env.MINIGAME_CLI_REASON,
        source: process.env.MINIGAME_CLI_SOURCE,
        version: process.env.MINIGAME_CLI_VERSION,
        build: process.env.MINIGAME_CLI_BUILD,
        sha256: process.env.MINIGAME_CLI_SHA256,
    }));
}

module.exports = { report };
