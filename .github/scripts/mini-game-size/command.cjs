'use strict';

const { resolveCli } = require('./resolve-cli.cjs');
const { selectPlatform } = require('./platforms.cjs');
const { readSizes, report } = require('./report.cjs');

// pulls.get can return a base SHA older than the current test merge.
async function getBaseTip (github, repo, baseRef) {
    const { data } = await github.rest.git.getRef({ ...repo, ref: 'heads/' + baseRef });
    return data.object.sha;
}

async function selectCommand ({ github, context, core }, env = process.env) {
    const { issue, comment, action } = context.payload;
    if (context.eventName !== 'issue_comment' || action !== 'created' || !issue?.pull_request || issue.state !== 'open') return;
    const match = /^@cocos-robot run (douyin|taobao) package size$/i.exec(comment.body.trim());
    if (!match) return;
    const { data: access } = await github.rest.repos.getCollaboratorPermissionLevel({
        ...context.repo, username: comment.user.login,
    });
    if (!['admin', 'write'].includes(access.permission)) return core.notice('Write access required.');

    const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: issue.number });
    if (pr.state !== 'open') return;
    // issue_comment has the default branch SHA. Pin a real test merge and both of its parents.
    if (!pr.merge_commit_sha || pr.mergeable === false) throw new Error('No test merge available. Resolve conflicts and retry.');
    const { data: merge } = await github.rest.repos.getCommit({ ...context.repo, ref: pr.merge_commit_sha });
    const baseRef = pr.base.ref;
    const tip = await getBaseTip(github, context.repo, baseRef);
    if (merge.parents.length !== 2 || merge.parents[0].sha !== tip || merge.parents[1].sha !== pr.head.sha) {
        throw new Error('The PR changed or its test merge is not ready. Retry the command.');
    }
    const cli = resolveCli({ url: env.CLI_URL, sha256: env.CLI_SHA256 });
    return { platform: match[1].toLowerCase(), baseRef, base: merge.parents[0].sha, head: pr.head.sha, merge: merge.sha, cli };
}

async function postResult ({ github, context, core }, selection, dir = 'artifacts') {
    const { platform, baseRef, base, head, merge, cli } = selection;
    const issue = context.payload.issue.number;
    const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: issue });
    if (pr.state !== 'open' || pr.head.sha !== head || pr.base.ref !== baseRef
        || await getBaseTip(github, context.repo, baseRef) !== base) {
        return core.notice('The PR changed or closed. Skipping the stale report.');
    }
    // Only numeric fields from the two build artifacts are rendered. Never execute PR code in this job.
    const { owner, repo } = context.repo;
    const run = context.serverUrl + '/' + owner + '/' + repo + '/actions/runs/' + context.runId;
    const body = [
        '## ' + selectPlatform(platform).name + ' package size',
        'PR head `' + head.slice(0, 7) + '` · Base `' + base.slice(0, 7) + '` → merge `' + merge.slice(0, 7) + '` · [Build logs](' + run + ')',
        report(readSizes(dir, 'base'), readSizes(dir, 'head'), cli, platform),
    ].join('\n\n');
    await github.rest.issues.createComment({ ...context.repo, issue_number: issue, body });
}

module.exports = { selectCommand, postResult };
