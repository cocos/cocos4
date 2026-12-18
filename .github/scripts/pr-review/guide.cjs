'use strict';

const { findPull } = require('./request.cjs');
const { explain } = require('./copilot.cjs');
const { alreadyPublished, render } = require('./report.cjs');
const { MARKER, scopeFor, source } = require('./scope.cjs');

function snapshot (pr) {
    return {
        number: pr.number, head: pr.head.sha, base: pr.base.sha, source: source(pr),
        trusted: ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(pr.author_association),
    };
}

// Use only GitHub's run metadata and current PR data. Never consume a PR's job output or artifact.
async function request (github, context) {
    const pr = await findPull(github, context);
    return pr && snapshot(pr);
}

async function current (github, context, expected) {
    const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: expected.number });
    return pr.state === 'open' && !pr.draft && pr.head.sha === expected.head && pr.base.sha === expected.base
        && source(pr) === expected.source ? pr : null;
}

async function existingGuide (github, context, pr) {
    const [existing] = await github.paginate(github.rest.issues.listComments, {
        ...context.repo, issue_number: pr.number, per_page: 100,
    }, ({ data }) => data.filter(c => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(MARKER + '\n')));
    return existing;
}

async function analyze (github, context, expected, mode, invoke) {
    const pr = await current(github, context, expected);
    if (!pr || !(mode === 'all' || (mode === 'trusted' && snapshot(pr).trusted))) return {};
    const existing = await existingGuide(github, context, pr);
    const scope = await scopeFor(github, context, pr, existing);
    if (alreadyPublished(existing?.body, scope.key)) {
        console.log('PR review Copilot stage=select status=skipped reason=already-published');
        return {};
    }
    return { ...explain(scope.files, invoke), key: scope.key };
}

async function publish (github, context, raw, expected) {
    const pr = await current(github, context, expected);
    if (!pr) return;
    const existing = await existingGuide(github, context, pr);
    const scope = await scopeFor(github, context, pr, existing);
    // Recheck independently. A skipped analysis or failed CLI install has no job output
    // and must not overwrite an identical, successfully published guide with rules.
    if (alreadyPublished(existing?.body, scope.key)) return;
    let notes = {};
    try {
        const parsed = JSON.parse(raw || '{}');
        if (parsed?.key === scope.key) notes = parsed;
    } catch {
        // Missing or malformed optional output must not suppress the deterministic guide.
    }

    const body = render(pr, scope.files, notes, scope);
    if (existing?.body === body || !await current(github, context, expected)) return;
    if (existing) {
        await github.rest.issues.updateComment({ ...context.repo, comment_id: existing.id, body });
    } else {
        await github.rest.issues.createComment({ ...context.repo, issue_number: pr.number, body });
    }
}

module.exports = { analyze, publish, request, snapshot };
