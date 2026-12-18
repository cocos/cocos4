'use strict';

const { checksFor, findPull } = require('./ci.cjs');
const { explain } = require('./copilot.cjs');
const { render } = require('./report.cjs');
const { MARKER, previous, scopeFor, source } = require('./scope.cjs');
const { summary, replaceSummary } = require('./summary.cjs');

async function current (github, context, event = context.payload.pull_request) {
    const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: event.number });
    return pr.state === 'open' && !pr.draft && pr.head.sha === event.head.sha && pr.base.sha === event.base.sha
        && source(pr) === source(event) ? pr : null;
}

async function commentsFor (github, context, pr) {
    const comments = await github.paginate(github.rest.issues.listComments, {
        ...context.repo, issue_number: pr.number, per_page: 100,
    }, ({ data }) => data.filter(c => c.user?.login === 'github-actions[bot]'));
    return { comments, existing: comments.find(c => c.body?.startsWith(MARKER + '\n')) };
}

async function analyze (github, context) {
    const pr = await current(github, context);
    if (!pr) return {};
    const { existing } = await commentsFor(github, context, pr);
    const scope = await scopeFor(github, context, pr, existing);
    return { ...explain(scope.files), key: scope.key };
}

async function publish (github, context, raw) {
    const pr = await current(github, context);
    if (!pr) return;
    const { comments, existing } = await commentsFor(github, context, pr);
    const scope = await scopeFor(github, context, pr, existing);
    let notes = {};
    try {
        const parsed = JSON.parse(raw || '{}');
        if (parsed?.key === scope.key) notes = parsed;
    } catch {
        // Missing or malformed optional output must not suppress the deterministic guide.
    }

    const ci = summary(pr, await checksFor(github, context, pr), comments);
    const body = render(pr, scope.files, notes, { ...scope, ci });
    if (existing?.body === body || !await current(github, context, pr)) return;
    if (existing) {
        await github.rest.issues.updateComment({ ...context.repo, comment_id: existing.id, body });
    } else {
        await github.rest.issues.createComment({ ...context.repo, issue_number: pr.number, body });
    }
}

// Completion events can update CI only. Never advance the review cursor or request AI again.
async function refresh (github, context) {
    const pr = await findPull(github, context);
    if (!pr) return;
    const { comments, existing } = await commentsFor(github, context, pr);
    const old = previous(existing?.body);
    if (!old || old.head !== pr.head.sha || old.repo !== source(pr)) return;
    const ci = await checksFor(github, context, pr);
    // A completed event should have at least one visible run. Do not erase a better snapshot.
    if (!ci.runs.length) return;
    const body = replaceSummary(existing.body, summary(pr, ci, comments));
    if (body === existing.body || Buffer.byteLength(body) >= 65536) return;
    const target = { ...context.repo, comment_id: existing.id };
    const { data: latest } = await github.rest.issues.getComment(target);
    if (latest.body !== existing.body || !await current(github, context, pr)) return;
    await github.rest.issues.updateComment({ ...target, body });
}

module.exports = { analyze, publish, refresh };
