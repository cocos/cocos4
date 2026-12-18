'use strict';

const REQUEST = 'PR review request';
const REQUEST_PATH = '.github/workflows/pr-review-request.yml';

function isPullRun (run, repo) {
    return run?.event === 'pull_request' && run.repository?.full_name === `${repo.owner}/${repo.repo}`
        && run.head_sha && run.head_branch && run.head_repository?.full_name
        && Array.isArray(run.pull_requests);
}

function sameRepo (a, b) {
    return (!a?.id || a.id === b?.id) && (!a?.full_name || a.full_name === b?.full_name);
}

function matches (run, pr) {
    if (pr.state !== 'open' || !sameRepo(run.repository, pr.base.repo)
        || !sameRepo(run.head_repository, pr.head.repo)
        || pr.head.ref !== run.head_branch || pr.head.sha !== run.head_sha) return false;
    if (!run.pull_requests.length) return true;
    return run.pull_requests.some(link => link.number === pr.number
        && (!link.head?.sha || link.head.sha === pr.head.sha)
        && (!link.head?.ref || link.head.ref === pr.head.ref)
        && sameRepo(link.head?.repo, pr.head.repo)
        && (!link.base?.ref || link.base.ref === pr.base.ref)
        && sameRepo(link.base?.repo, pr.base.repo));
}

function predates (run, pr) {
    return Date.parse(run.created_at) < Date.parse(pr.created_at);
}

// Fork runs frequently have pull_requests: []. A head can target more than one base.
async function uniquePull (github, context, run) {
    const owner = run.head_repository.full_name.split('/')[0];
    const { data } = await github.rest.pulls.list({
        ...context.repo, state: 'open', head: `${owner}:${run.head_branch}`, per_page: 100,
    });
    if (data.length >= 100) return null;
    const candidates = data.filter(pr => matches(run, pr));
    return candidates.length === 1 ? candidates[0] : null;
}

async function findPull (github, context) {
    const { action, workflow_run, repository } = context.payload;
    const run = { repository, ...workflow_run };
    if (context.eventName !== 'workflow_run' || action !== 'completed' || run?.status !== 'completed'
        || !isPullRun(run, context.repo) || repository?.full_name !== run.repository.full_name) return null;
    try {
        const pr = await uniquePull(github, context, run);
        return pr && !pr.draft && !predates(run, pr) ? pr : null;
    } catch {
        return null;
    }
}

async function checksFor (github, context, pr) {
    const result = { runs: [] };
    const latest = new Map();
    try {
        const { data } = await github.rest.actions.listWorkflowRunsForRepo({
            ...context.repo, event: 'pull_request', head_sha: pr.head.sha, per_page: 100,
        });
        if (data.total_count > data.workflow_runs.length) result.truncated = true;
        const runs = data.workflow_runs.filter(run => run.name !== REQUEST && run.path !== REQUEST_PATH
            && isPullRun(run, context.repo) && matches(run, pr) && !predates(run, pr));
        const unlinked = runs.find(run => !run.pull_requests.length);
        if (unlinked && (await uniquePull(github, context, unlinked).catch(() => null))?.number !== pr.number) {
            result.unavailable = true;
        }
        for (const run of runs) {
            if (!run.pull_requests.length && result.unavailable) continue;
            if (!Number.isSafeInteger(run.id) || !run.workflow_id || !run.name || !run.status) continue;
            // A re-run keeps its id. updated_at could rank an older run above a new one.
            const previous = latest.get(run.workflow_id);
            if (!previous || previous.id < run.id) latest.set(run.workflow_id, run);
        }
        result.runs = [...latest.values()]
            .map(({ name, id, status, conclusion }) => ({ name, id, status, conclusion }))
            .sort((a, b) => a.name.localeCompare(b.name, 'en') || a.id - b.id);
    } catch {
        result.unavailable = true;
    }
    return result;
}

module.exports = { REQUEST, REQUEST_PATH, checksFor, findPull };
