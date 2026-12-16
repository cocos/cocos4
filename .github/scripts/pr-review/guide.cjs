'use strict';

const { explain } = require('./copilot.cjs');
const { MARKER, render } = require('./report.cjs');

async function current (github, context) {
    const event = context.payload.pull_request;
    const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: event.number });
    return pr.state === 'open' && !pr.draft && pr.head.sha === event.head.sha && pr.base.sha === event.base.sha
        && pr.head.repo?.full_name === event.head.repo?.full_name ? pr : null;
}

async function filesFor (github, context) {
    const files = await github.paginate(github.rest.pulls.listFiles, {
        ...context.repo, pull_number: context.payload.pull_request.number, per_page: 100,
    });
    // Both jobs assign numeric IDs in the same order, independent of API page order.
    return files.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
}

async function analyze (github, context) {
    if (!await current(github, context)) return {};
    return explain(await filesFor(github, context));
}

async function publish (github, context, raw) {
    const pr = await current(github, context);
    if (!pr) return;
    let notes = {};
    try {
        notes = JSON.parse(raw || '{}');
    } catch {
        // Missing or malformed optional output must not suppress the deterministic guide.
    }

    // Only the GitHub API supplies the destination, file list, counts and links.
    const files = await filesFor(github, context);
    const body = render(pr, files, notes);
    const target = { ...context.repo, issue_number: pr.number };
    const [existing] = await github.paginate(github.rest.issues.listComments, { ...target, per_page: 100 },
        ({ data }) => data.filter(c => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(MARKER + '\n')));
    if (existing?.body === body || !await current(github, context)) return;
    if (existing) {
        await github.rest.issues.updateComment({ ...context.repo, comment_id: existing.id, body });
    } else {
        await github.rest.issues.createComment({ ...target, body });
    }
}

module.exports = { analyze, publish };
