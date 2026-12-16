'use strict';

const { createHash } = require('node:crypto');
const { plain } = require('./copilot.cjs');

const MARKER = '<!-- cocos4-pr-review-guide:v1 -->';
// Reserve space for the heading, review questions and links within GitHub's comment limit.
const TABLE_LIMIT = 54000;

function group (path) {
    if (/^(tests?|native\/tests)\//.test(path)) return path.includes('/demo/') ? '示例' : '测试';
    if (/^(\.github|scripts|build|tools)\//.test(path) || path === 'native/external-config.json' || !path.includes('/')) return '构建与仓库配置';
    const parts = path.split('/');
    if (parts[0] === 'cocos' || parts[0] === 'native') return parts.slice(0, -1).slice(0, 3).join('/');
    return parts[0];
}

// Never let model output, filenames or source symbols supply Markdown, mentions or commands.
function escape (text) {
    return text.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .replace(/[\\@#&|<>\x60*_~\[\]()!.:]/g, c => '&#' + c.charCodeAt(0) + ';');
}

function link (pr, file) {
    const id = createHash('sha256').update(file.filename).digest('hex');
    const name = file.filename.length > 180 ? '…' + file.filename.slice(-177) : file.filename;
    return '[' + escape(name) + '](' + pr.html_url + '/files#diff-' + id + ')';
}

function describe (file) {
    const action = { added: '新增', removed: '删除', renamed: '重命名', modified: '修改' }[file.status] || '变更';
    if (file.status === 'renamed') return '原路径 ' + file.previous_filename;
    if (!file.patch) return action + '文件，未提供文本差异';
    const names = new Set();
    for (const line of file.patch.split('\n')) {
        const match = /^[+-]\s*(?:(?:export|default|declare|abstract|async|public|private|static)\s+)*(?:class|function|interface|enum|type|struct|get|set)\s+([a-zA-Z_$][\w$]{0,40})\b/.exec(line)
            || /^[+-]\s*"([^"]{1,48})"\s*:/.exec(line)
            || /^[+-]\s*(?:public |private |protected )?(?!(?:for|while|return|switch|catch|throw|else|new|typeof|delete|void)\b)([a-zA-Z_$][\w$]{2,40})\??\s*\(/.exec(line);
        if (match) names.add(match[1]);
        if (names.size >= 3) break;
    }
    if (names.size) return action + '涉及 ' + [...names].join('、');
    if (file.filename.startsWith('tests/')) return action + '测试或示例，执行结果见 CI';
    return action + '文件，详见差异';
}

const checks = [
    [/^(?:exports|@types|cocos\/serialization)\/|\/(?:framework|spec)\//, '公开接口和序列化默认值是否兼容旧项目？'],
    [/^(?:cc\.config\.json|package(?:-lock)?\.json|native\/external-config\.json|editor\/engine-features\/)/, '旧项目的依赖、功能裁剪或包体会变化吗？'],
    [/^native\/(?!tests\/)|^cocos\/.*\.jsb\./, '原生平台的行为与脚本接口是否一致？'],
    [/^\.github\/workflows\//, '工作流是否限制令牌权限，并隔离来自 fork 的输入？'],
];

function render (pr, files, notes = {}) {
    const byId = new Map();
    for (const item of Array.isArray(notes?.files) ? notes.files : []) {
        if (Number.isInteger(item?.id) && files[item.id]?.patch && plain(item.why)) byId.set(item.id, item);
    }
    const groups = new Map();
    const focus = [];
    for (const [id, file] of files.entries()) {
        const key = group(file.filename);
        if (!groups.has(key)) groups.set(key, []);
        const note = byId.get(id);
        const reason = note ? 'AI · ' + note.why : describe(file);
        groups.get(key).push('| ' + link(pr, file) + ' | +' + file.additions + ' −' + file.deletions
            + ' | ' + escape(reason) + ' |');
        if (plain(note?.question)) focus.push('AI · ' + escape(note.question) + ' ' + link(pr, file));
    }

    for (const [pattern, question] of checks) {
        const file = files.find(f => pattern.test(f.filename));
        if (file && focus.length < 3) focus.push(question + ' ' + link(pr, file));
    }
    if (!focus.length && files.length) {
        const largest = files.reduce((a, b) => a.changes >= b.changes ? a : b);
        focus.push('改动行数最多的文件是否覆盖原有使用方式和边界情况？ ' + link(pr, largest));
    }
    const sections = [];
    let shown = 0;
    let size = 0;
    for (const [name, rows] of groups) {
        const heading = '<details>\n<summary>' + escape(name) + ' · ' + rows.length + ' 个文件</summary>\n\n'
            + '| 文件 | 行数 | 改动说明 |\n| --- | ---: | --- |\n';
        const visible = [];
        size += Buffer.byteLength(heading) + 20;
        for (const row of rows) {
            const length = Buffer.byteLength(row) + 1;
            if (size + length > TABLE_LIMIT) break;
            size += length;
            visible.push(row);
        }
        if (visible.length) sections.push(heading + visible.join('\n') + '\n\n</details>');
        shown += visible.length;
        if (visible.length < rows.length) break;
    }
    const testCount = groups.get('测试')?.length || 0;
    const demoCount = groups.get('示例')?.length || 0;
    const summary = pr.changed_files + ' 个文件 · +' + pr.additions + ' −' + pr.deletions
        + ' · 涉及 ' + groups.size + ' 个模块或目录，其中测试 ' + testCount + ' 个文件、示例 ' + demoCount + ' 个文件。';
    const status = byId.size ? 'Copilot 解读了 ' + byId.size + ' 个文件的差异片段，AI 建议需人工确认。'
        : '使用规则摘要，未获得 Copilot 解读。';
    return [
        MARKER,
        '## 审查导览 · ' + pr.head.sha.slice(0, 10),
        summary,
        byId.size && plain(notes.summary) && 'Copilot · ' + escape(notes.summary),
        '> ' + status + '测试结果请查看 CI。',
        focus.length && '### 建议先看\n\n' + focus.slice(0, 3).map(q => '- ' + q).join('\n'),
        shown < pr.changed_files && '**仅展示 ' + shown + ' / ' + pr.changed_files + ' 个文件，请同时查看完整差异。**',
        ...sections,
        '[完整差异](' + pr.html_url + '/files) · [CI 检查](' + pr.html_url + '/checks)',
    ].filter(Boolean).join('\n\n');
}

module.exports = { MARKER, render };
