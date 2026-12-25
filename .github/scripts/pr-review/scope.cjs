'use strict';

const { createHash } = require('node:crypto');

const MARKER = '<!-- cocos4-pr-review-guide:v1 -->';
const reasons = {
    base: '目标分支、基线或来源已变化',
    history: '上次提交不是当前提交的祖先，历史可能已重写',
    limit: '增量文件数达到 GitHub 比较接口上限',
    unknown: '无法可靠取得增量差异',
};

function source (pr) {
    // Bind the cursor to the PR, source repository and target branch without embedding user input.
    return createHash('sha256').update(JSON.stringify([pr.number, pr.head.repo?.id || pr.head.repo?.full_name, pr.base.ref])).digest('hex');
}

function revision (pr, scope) {
    const fields = [pr.head.sha, pr.base.sha, source(pr), scope.since || '-', scope.reason || '-'];
    return MARKER + '\n<!-- revision ' + fields.join(' ') + ' -->';
}

function previous (body) {
    if (!body?.startsWith(MARKER + '\n')) return null;
    const line = body.split('\n', 2)[1];
    const match = /^<!-- revision ([0-9a-f]{40}) ([0-9a-f]{40}) ([0-9a-f]{64}) ([0-9a-f]{40}|-) ([a-z]+|-) -->$/.exec(line);
    if (!match) return null;
    const [, head, base, repo, since, reason] = match;
    return { head, base, repo, since: since === '-' ? undefined : since, reason: Object.hasOwn(reasons, reason) ? reason : undefined };
}

async function delta (github, context, pr, old) {
    if (!old) return {};
    if (old.repo !== source(pr) || old.base !== pr.base.sha) return { reason: 'base' };
    // A rerun for the same SHA must keep the original range.
    const since = old.head === pr.head.sha ? old.since : old.head;
    if (!since) return { reason: old.reason };
    try {
        const { data } = await github.rest.repos.compareCommitsWithBasehead({
            ...context.repo, basehead: since + '...' + pr.head.sha, per_page: 1,
        });
        if (data.status !== 'ahead' || data.behind_by !== 0 || data.base_commit?.sha !== since
            || data.merge_base_commit?.sha !== since) return { reason: 'history' };
        // GitHub returns files only on page one and caps that list at 300.
        if (data.files?.length >= 300) return { reason: 'limit' };
        if (Array.isArray(data.files) && data.files.length && data.files.every(f => f?.filename)) {
            return { since, files: data.files };
        }
    } catch {
        // Old fork commits may no longer be reachable.
    }
    return { reason: 'unknown' };
}

async function scopeFor (github, context, pr, existing) {
    const scope = await delta(github, context, pr, previous(existing?.body));
    scope.files ??= await github.paginate(github.rest.pulls.listFiles, {
        ...context.repo, pull_number: pr.number, per_page: 100,
    });
    scope.files.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
    // Analysis and publication fetch independently. Discard positional AI notes if they disagree.
    const hash = createHash('sha256').update(revision(pr, scope));
    for (const f of scope.files) {
        hash.update(JSON.stringify([f.filename, f.previous_filename, f.status, f.additions, f.deletions, f.patch]));
    }
    scope.key = hash.digest('hex');
    return scope;
}

module.exports = { MARKER, previous, reasons, revision, scopeFor, source };
