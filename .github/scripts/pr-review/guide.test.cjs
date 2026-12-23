'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { explain } = require('./copilot.cjs');
const { MARKER, render } = require('./report.cjs');
const { publish, snapshot } = require('./guide.cjs');

const pr = {
    number: 42, state: 'open', draft: false, html_url: 'https://github.com/cocos/cocos4/pull/42',
    base: { sha: 'b'.repeat(40) }, head: { sha: 'a'.repeat(40), repo: { full_name: 'fork/cocos4' } },
    changed_files: 1, additions: 2, deletions: 1,
};
const file = {
    filename: 'cocos/rendering/pipeline.ts', status: 'modified', additions: 2, deletions: 1, changes: 3,
    patch: '@@ -1 +1,2 @@\n-export class Old {}\n+export class Pipeline {}\n+// comments',
};
const bot = { login: 'github-actions[bot]' };

test('group by module, keep rename and binary entries, and link directly to the diff', () => {
    const files = [file, { ...file, filename: 'native/lib.a', patch: undefined },
        { ...file, filename: 'tests/new.ts', status: 'renamed', previous_filename: 'tests/old.ts' }];
    const body = render({ ...pr, changed_files: files.length }, files);
    assert.match(body, /<summary>cocos\/rendering · 1 个文件/);
    assert.match(body, /pull\/42\/files#diff-[0-9a-f]{64}/);
    assert.match(body, /Old、Pipeline/);
    assert.match(body, /未提供文本差异/);
    assert.match(body, /原路径 tests\/old/);
    assert.equal(body.match(/<details>/g).length, 3);
    assert.equal(body.match(/<\/details>/g).length, 3);
});

test('filter inventions, limit excerpts, and accept a partial Copilot explanation', () => {
    const files = [{ ...file, patch: 'a'.repeat(3000) }, { ...file, filename: 'package-lock.json' }];
    const notes = explain(files, ({ overview, patches }) => {
        assert.deepEqual(overview, [file.filename]);
        assert.equal(patches.length, 1);
        assert.ok(patches[0].patch.length <= 1600);
        return { summary: '渲染路径更新', files: [{ id: 0, why: '调整管线' }, { id: 1, why: '未提供' }],
            focus: { id: 0, question: '旧材质需要升级吗？' } };
    });
    const text = render({ ...pr, changed_files: 2 }, files, notes);
    assert.match(text, /Copilot · 渲染路径更新/);
    assert.match(text, /AI · 调整管线/);
    assert.match(text, /旧材质需要升级吗/);
    assert.doesNotMatch(text, /AI · 未提供/);
});

test('bound model calls and stop on failure without dropping the remaining files', () => {
    const files = Array.from({ length: 130 }, (_, i) => ({ ...file, filename: 'cocos/a/' + i + '.ts' }));
    let calls = 0;
    explain(files, ({ patches }) => { ++calls; return { files: [{ id: patches[0].id, why: '调整管线' }] }; });
    assert.equal(calls, 5);
    const notes = explain(files, () => { throw Error('unavailable'); });
    const body = render({ ...pr, changed_files: files.length }, files, notes);
    assert.match(body, /使用规则摘要/);
    assert.match(body, /cocos\/a\/129/);
});

test('filenames and model text cannot generate comments, links or mentions', () => {
    const files = [{ ...file, filename: 'x</summary>/a|b\n@cocos-robot [link](https://bad)' }];
    const text = render(pr, files, {
        summary: '@cocos-robot run test cases',
        files: [{ id: 0, why: 'a|b **text**', question: '<img src=x>' }],
    });
    assert.doesNotMatch(text, /@cocos|<img|https:\/\/bad|x<\/summary>|a\|b|\*\*text/);
    assert.match(text, /AI · a&#124;b/);
});

test('large reports close every table and disclose truncation', () => {
    const files = Array.from({ length: 3000 }, (_, i) => ({ ...file, filename: 'cocos/a/' + i + '.ts' }));
    const focus = [0, 20, 40].map(id => {
        files[id].filename = 'cocos/a/' + ('_'.repeat(240) + '/').repeat(4) + id + '.ts';
        return { id, why: 'test', question: '_'.repeat(120) };
    });
    const body = render({ ...pr, changed_files: 3010 }, files, { files: focus });
    assert.ok(Buffer.byteLength(body) < 65536);
    assert.match(body, /仅展示 \d+ \/ 3010/);
    assert.match(body, /<\/details>\n\n\[完整差异\]/);
});

test('ignore control flow in the symbol fallback', () => {
    const body = render(pr, [{ ...file, patch: '+ for (const x of xs) {\n+ return (x + 1);\n+ public run () {' }]);
    assert.match(body, /涉及 run/);
    assert.doesNotMatch(body, /for、|return、/);
});

test('independently guard rule summaries and AI fields in the write-enabled publisher', () => {
    const token = 'ghp_' + 'x'.repeat(36);
    const files = [
        { ...file, filename: 'cocos/' + token + '/a.ts' },
        { ...file, status: 'renamed', previous_filename: 'keys/' + token + '.pem' },
        { ...file, filename: 'cc.config.json', patch: '+class Hidden {}\n+password=demo-test\n+context.buildTimeConstants.HIDDEN' },
        { ...file, filename: 'cocos/ok.ts' },
        { ...file, filename: 'cocos/ok2.ts' },
    ];
    const notes = {
        summary: '密码为 demo-test',
        files: [{ id: 0, why: 'Hidden' }, { id: 2, why: 'Hidden' }, { id: 3, why: token },
            { id: 4, why: '保留安全说明', question: 'Bearer test-token' }],
    };
    for (const body of [render(pr, files), render(pr, files, notes)]) {
        assert.doesNotMatch(body, /x{36}|Hidden|HIDDEN|demo-test|test-token|\.pem/);
        assert.match(body, /已过滤疑似敏感内容/);
        assert.match(body, /已隐藏敏感路径/);
        assert.match(body, /Old、Pipeline/);
    }
    assert.match(render(pr, files, notes), /AI · 保留安全说明/);
});

async function replay (comments, after = pr, notes = '') {
    const writes = [];
    let reads = 0;
    const context = { repo: { owner: 'cocos', repo: 'cocos4' }, payload: { pull_request: pr } };
    const rest = {
        pulls: { get: async () => ({ data: reads++ ? after : pr }), listFiles: 'files' },
        issues: { listComments: 'comments', createComment: o => writes.push(o), updateComment: o => writes.push(o) },
    };
    const paginate = (method, opts, map) => {
        assert.equal(opts.per_page, 100);
        return method === 'files' ? [file] : map({ data: comments });
    };
    await publish({ rest, paginate }, context, notes, snapshot(pr));
    return writes;
}

test('only replace the marked bot comment, skip identical content and tolerate invalid AI output', async () => {
    const other = [{ id: 11, user: { login: 'author' }, body: MARKER + '\n' },
        { id: 12, user: bot, body: '## Interface Check Report' }];
    const [posted] = await replay(other, pr, 'invalid');
    assert.equal(posted.issue_number, 42);
    assert.match(posted.body, /使用规则摘要/);
    const old = { id: 13, user: bot, body: MARKER + '\nold' };
    const [updated] = await replay([...other, old]);
    assert.equal(updated.comment_id, 13);
    assert.equal(updated.body, posted.body);
    assert.deepEqual(await replay([{ ...old, body: updated.body }]), []);
});

test('never publish an obsolete revision, closed PR, changed source or draft', async () => {
    for (const change of [{ head: { ...pr.head, sha: 'new' } }, { base: { sha: 'new' } },
        { head: { ...pr.head, repo: null } }, { state: 'closed' }, { draft: true }]) {
        assert.deepEqual(await replay([], { ...pr, ...change }), []);
    }
});
