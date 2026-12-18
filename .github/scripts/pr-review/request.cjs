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
    const { action, workflow_run, workflow, repository } = context.payload;
    const run = { repository, ...workflow_run };
    if (context.eventName !== 'workflow_run' || action !== 'completed' || run?.status !== 'completed'
        || run.name !== REQUEST || (workflow?.path || run.path) !== REQUEST_PATH || run.conclusion !== 'success'
        || !isPullRun(run, context.repo) || repository?.full_name !== run.repository.full_name) return null;
    try {
        const pr = await uniquePull(github, context, run);
        return pr && !pr.draft && !predates(run, pr) ? pr : null;
    } catch {
        return null;
    }
}

module.exports = { findPull };
