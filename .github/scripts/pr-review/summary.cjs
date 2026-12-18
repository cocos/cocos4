'use strict';

const START = '<!-- review-ci -->';
const END = '<!-- /review-ci -->';

// Filenames, workflow names, source symbols and model output are all untrusted Markdown.
function escape (text) {
    return text.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .replace(/[\\@#&|<>\x60*_~\[\]()!.:]/g, c => '&#' + c.charCodeAt(0) + ';');
}

function repositoryURL (pr) {
    return pr.html_url.replace(/\/pull\/\d+$/, '');
}

// Legacy CCTest replies identify the dispatch run, but do not pin the tested PR revision.
function history (pr, comments) {
    const reports = [];
    for (const { id, user, body, created_at } of comments) {
        if (user?.login !== 'github-actions[bot]' || !Number.isSafeInteger(id)
            || !/^@[\w-]+, Please check the result of \x60run test cases\x60:\r?\n- Test Platform: PR-Test\r?\n/.test(body)) continue;
        const run = /^- GitHub Action: (https:\/\/github\.com\/[\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)\r?$/m.exec(body);
        const result = /^- Task Result: (PASS|FAIL)\r?$/m.exec(body)?.[1];
        if (!result || run?.[1] !== repositoryURL(pr)) continue;
        const failure = /^\| ([\w-]+) \|[^|\n]*\|[^|\n]*\|\s*FAIL\s*\|[^|\n]*\|\s*([\w-]{1,64})\s*\|/m.exec(body);
        const detail = failure ? ' · ' + escape(failure[1] + ' / ' + failure[2]) : '';
        reports.push({ run: run[2], id, created_at, link: '[' + result + detail + '](' + pr.html_url + '#issuecomment-' + id + ')' });
    }
    if (!reports.length) return '';
    reports.sort((a, b) => b.id - a.id);
    const latest = reports.filter(item => item.run === reports[0].run).slice(0, 3);
    const time = Date.parse(reports[0].created_at);
    const date = Number.isFinite(time) ? new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC · ' : '';
    return 'CCTest 历史回帖（未确认提交，不计入本次 CI） · ' + date + latest.map(item => item.link).join(' · ');
}

function state (run) {
    if (run.status !== 'completed') return run.status === 'in_progress' ? '运行中' : '等待中';
    switch (run.conclusion) {
    case 'success': return '通过';
    case 'skipped': return '跳过';
    case 'cancelled': return '取消';
    case 'failure': case 'timed_out': case 'startup_failure': return '失败';
    default: return '待核实';
    }
}

function summary (pr, { runs, unavailable, truncated }, comments) {
    const lines = [START, '### CI · 当前提交的 PR 工作流'];
    if (unavailable || truncated) lines.push('部分检查无法确认，结果可能不完整。');
    if (!runs.length) lines.push('尚无可确认的检查结果。');
    const order = ['失败', '待核实', '取消', '运行中', '等待中', '跳过', '通过'];
    const groups = order.map(label => ({ label, items: runs.filter(run => state(run) === label) })).filter(g => g.items.length);
    const counts = groups.map(g => g.label + ' ' + g.items.length).join(' · ');
    lines.push('**' + (counts || 'CI') + '** · [全部检查](' + pr.html_url + '/checks)');
    const links = [];
    let budget = 3100;
    for (const { label, items } of groups) {
        const entries = [];
        for (const item of items) {
            const link = '[' + escape(item.name.slice(0, 70)) + '](' + repositoryURL(pr) + '/actions/runs/' + item.id + ')';
            budget -= Buffer.byteLength(link) + 10;
            if (budget < 0) break;
            entries.push(link);
        }
        if (entries.length) links.push('- ' + label + ' · ' + entries.join(' · '));
    }
    lines.push(links.join('\n'), history(pr, comments), END);
    return lines.filter(Boolean).join('\n\n');
}

function replaceSummary (body, block) {
    const start = body.indexOf(START);
    const end = body.indexOf(END);
    if (start < 0 || end < start || start !== body.lastIndexOf(START) || end !== body.lastIndexOf(END)) return body;
    return body.slice(0, start) + block + body.slice(end + END.length);
}

module.exports = { escape, repositoryURL, summary, replaceSummary };
