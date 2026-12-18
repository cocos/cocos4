const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const presets = require('./package-size-presets');

// Keep the Ubuntu runner's existing byte count, including directory entries.
function packageSize (directory) {
    return Number.parseInt(execFileSync('du', ['-sb', directory], { encoding: 'utf8' }), 10);
}

function report (root, entries, size = packageSize) {
    const groups = new Map();
    for (const { name, title, group } of entries) {
        const directory = `build-cc-out-${name}`;
        const before = size(path.join(root, 'package-for-compare-base', directory));
        const after = size(path.join(root, 'package-for-compare-head', directory));
        const diff = after - before;
        const icon = diff > 0 ? '⚠️ +' : diff < 0 ? '👍 ' : '✅ ';
        if (!groups.has(group)) groups.set(group, [`| ${group} | Before | After | Diff |`, '|:-:|:-:|:-:|:-:|']);
        groups.get(group).push(`| ${title} | ${before} bytes | ${after} bytes | ${icon}${diff} bytes |`);
    }
    return '## Code Size Check Report\n' + Array.from(groups.values(), (rows) => rows.join('\n')).join('\n\n');
}

if (require.main === module) {
    const file = 'interface-diff.txt';
    const diff = fs.readFileSync(file, 'utf8');
    const summary = report('artifacts', presets);
    console.log(summary);
    fs.writeFileSync(file, `${summary}\n\n${diff}`);
}

module.exports = { report };
