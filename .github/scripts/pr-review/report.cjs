'use strict';

const { createHash } = require('node:crypto');
const { plain } = require('./copilot.cjs');
const { categories, category, questions, GENERATED } = require('./classify.cjs');
const { MARKER, revision, reasons } = require('./scope.cjs');
const { sensitiveFile } = require('./sensitive.cjs');

// Leave room for questions, links and headings, including escaped filenames.
const TABLE_LIMIT = 51000;

// Filenames, source symbols and model output are all untrusted Markdown.
function escape (text) {
    return text.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .replace(/[\\@#&|<>\x60*_~\[\]()!.:]/g, c => '&#' + c.charCodeAt(0) + ';');
}

function repositoryURL (pr) {
    return pr.html_url.replace(/\/pull\/\d+$/, '');
}

function group (path) {
    if (/^(tests?|native\/tests)\//.test(path)) return path.includes('/demo/') ? '示例' : '测试';
    if (/^(\.github|scripts|build|tools)\//.test(path) || path === 'native/external-config.json' || !path.includes('/')) return '构建与仓库配置';
    const parts = path.split('/');
    if (parts[0] === 'cocos' || parts[0] === 'native') return parts.slice(0, -1).slice(0, 3).join('/');
    return parts[0];
}

function link (url, file, limit = 180) {
    const id = createHash('sha256').update(file.filename).digest('hex');
    if (file.hiddenPath) return '[已隐藏敏感路径](' + url + '#diff-' + id + ')';
    const name = file.filename.length > limit ? '…' + file.filename.slice(1 - limit) : file.filename;
    return '[' + escape(name) + '](' + url + '#diff-' + id + ')';
}

function describe (file) {
    if (file.withheld) return '已过滤疑似敏感内容，请查看差异';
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
    if (file.filename.startsWith('tests/')) return action + '测试或示例，执行结果见 GitHub Checks';
    return action + '文件，详见差异';
}

// Store only a digest, bound to this review range and the actual published text.
// Bump the version if a new filter or prompt must invalidate previous guides.
function completion (key, body) {
    return '\n\n<!-- copilot:v1 ' + createHash('sha256').update(key).update(body).digest('hex') + ' -->';
}

function alreadyPublished (body, key) {
    const index = body?.lastIndexOf('\n\n<!-- copilot:v1 ');
    return index > 0 && body.slice(index) === completion(key, body.slice(0, index));
}

function render (pr, files, notes = {}, scope = {}) {
    // The publisher fetches its own patches. Neither AI output nor rule-based summaries
    // should echo a sensitive path, symbol or old filename, even if analysis was skipped.
    files = files.map(f => sensitiveFile(f)
        ? { ...f, patch: undefined, withheld: true, hiddenPath: sensitiveFile({ filename: f.filename }) }
        : f);
    const all = pr.html_url + '/files';
    const diff = scope.since ? repositoryURL(pr) + '/compare/' + scope.since + '...' + pr.head.sha : all;
    const byId = new Map();
    for (const item of Array.isArray(notes?.files) ? notes.files : []) {
        if (Number.isInteger(item?.id) && files[item.id]?.patch && plain(item.why)) byId.set(item.id, item);
    }
    const kinds = categories.map(name => ({ name, count: 0, added: 0, removed: 0, groups: new Map() }));
    const byName = new Map(kinds.map(kind => [kind.name, kind]));
    const focus = [];
    for (const [id, file] of files.entries()) {
        const kind = byName.get(category(file.filename));
        const key = file.hiddenPath ? '已隐藏敏感路径' : group(file.filename);
        kind.count++;
        kind.added += file.additions;
        kind.removed += file.deletions;
        if (!kind.groups.has(key)) kind.groups.set(key, []);
        const note = byId.get(id);
        const reason = note ? 'AI · ' + note.why : describe(file);
        kind.groups.get(key).push('| ' + link(diff, file) + ' | +' + file.additions + ' −' + file.deletions
            + ' | ' + escape(reason) + ' |');
        if (plain(note?.question)) focus.push('AI · ' + escape(note.question) + ' ' + link(diff, file, 72));
    }
    focus.push(...questions(files.filter(f => !f.withheld), f => link(diff, f, 72)));

    const sections = [];
    let shown = 0;
    let size = 0;
    outer: for (const kind of kinds) {
        if (!kind.count) continue;
        const title = '#### ' + kind.name + ' · ' + kind.count + ' 个文件 · +' + kind.added + ' −' + kind.removed;
        size += Buffer.byteLength(title) + 4;
        let first = true;
        for (const [name, rows] of kind.groups) {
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
            if (!visible.length) break outer;
            if (first) sections.push(title);
            first = false;
            sections.push(heading + visible.join('\n') + '\n\n</details>');
            shown += visible.length;
            if (visible.length < rows.length) break outer;
        }
    }

    const total = scope.since ? files.length : pr.changed_files;
    const full = '[全量 ' + pr.changed_files + ' 个文件](' + all + ') · +' + pr.additions + ' −' + pr.deletions;
    const additions = scope.since ? files.reduce((s, f) => s + f.additions, 0) : pr.additions;
    const delta = '[本轮 ' + files.length + ' 个文件](' + diff + ') · +' + additions
        + ' −' + files.reduce((s, f) => s + f.deletions, 0);
    const status = byId.size ? 'Copilot 解读了 ' + byId.size + ' 个文件的差异片段，AI 建议需人工确认。'
        : '使用规则摘要，未获得 Copilot 解读。';
    const generated = byName.get(GENERATED);
    const body = [
        revision(pr, scope),
        '## 审查导览 · ' + pr.head.sha.slice(0, 10),
        scope.since ? '相对上次导览 ' + scope.since.slice(0, 10) + ' 的增量复审 · ' + delta + ' ／ ' + full : full,
        scope.reason && '> ' + reasons[scope.reason] + '，本轮展示完整 PR。',
        kinds.filter(k => k.count).map(k => k.name + ' ' + k.count).join(' · '),
        generated.added && additions && '本轮快照与生成文件新增 ' + generated.added + ' 行，占本轮新增的 '
            + (100 * generated.added / additions).toFixed(1) + '%，已单独列在末尾。',
        byId.size && plain(notes.summary) && 'Copilot · ' + escape(notes.summary),
        '> ' + status,
        focus.length && '### 建议先看\n\n' + focus.slice(0, 3).map(q => '- ' + q).join('\n'),
        shown < total && '**仅展示 ' + shown + ' / ' + total + ' 个文件，请同时查看完整差异。**',
        ...sections,
        '[完整差异](' + all + ') · [GitHub Checks](' + pr.html_url + '/checks)',
    ].filter(Boolean).join('\n\n');
    return byId.size && notes.complete === true && scope.key ? body + completion(scope.key, body) : body;
}

module.exports = { alreadyPublished, MARKER, render };
