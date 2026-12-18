# PR review guide

[The workflow](../../workflows/pr-review-guide.yml) posts one Chinese-language guide per non-draft PR. It refreshes that comment on new commits, reopen and ready-for-review events. It neither approves PRs nor runs or selects engine tests.

## Trigger and permissions

The [PR request](../../workflows/pr-review-request.yml) runs on `pull_request` with no token permissions, checkout or artifacts. Its successful completion triggers the guide on the default branch through `workflow_run`. The guide checks the workflow identity and resolves the current PR from GitHub using its source repository, branch and head SHA. Ambiguous fork matches and drafts are skipped. The publisher checks the revision again before writing. No exception to the public repository policy for `pull_request_target` is needed.

The guide must be present on the default branch before it can publish. If GitHub requires approval for a fork workflow, the request must run first. A successful request alone only confirms that the signal was sent.

## Review without Copilot

- The first guide covers the full PR. Later guides compare the last **published guide** to the new head, independently of any individual's review status. Repeating an event for the same head preserves the comparison range. File links open the comparison, including changes reverted since the last guide. The full PR is always linked.
- A new base SHA, changed target or source, rewritten history, missing cursor, failed comparison or [300-file comparison limit](https://docs.github.com/en/rest/commits/commits#compare-two-commits) falls back to the full PR. Only the marked GitHub Actions bot comment can supply the previous revision.
- Path rules separate implementation, interfaces and configuration, replacement modules, tests and examples, assets and documentation, and generated files including snapshots. Questions link related changed files, such as a script pipeline, its native counterpart and a rendering test. These are review suggestions. They do not establish coverage.
- CI lists the latest run per `pull_request` workflow on the current head, excluding the request signal itself. Skipped checks, cancellations, pending checks and failures stay distinct. Ambiguous fork matches are withheld. The summary flags incomplete reads, including more than 100 runs. The Checks link gives the full GitHub view.
- The listed workflows' completion events refresh only the CI section of the same guide, with no Copilot call. Keep the `workflow_run` list in sync when renaming or adding PR workflows. The guide never checks out a PR, downloads its artifacts or runs code from it.
- Legacy CCTest replies lack a verified head SHA. Links to the latest visible group of bot replies are historical context only. A later manual test reply does not trigger a refresh by itself. A workflow conclusion does not establish a testcase result.

## Enable Copilot

The default guide groups files, lists changed symbols and line counts, links to diffs, and suggests review questions using rules. For explanations of intent and impact, first confirm that the organization permits [Copilot CLI in Actions](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli-in-actions). The organization pays for this usage.

Set the Actions **repository variable** `PR_REVIEW_COPILOT` under **Settings → Secrets and variables → Actions → Variables**.

| Value | Who can trigger Copilot |
| --- | --- |
| Unset | Nobody. Rules still run. |
| `trusted` | PR authors identified by GitHub as an owner, organization member or collaborator, including their forks. |
| `all` | Every PR author. External contributors can incur usage on each push. |

No PAT is needed. The analysis job sends filenames and patch excerpts from the review range to Copilot using the job token. It processes up to five batches of 20 files, prioritizing implementation and configuration, with at most 1,600 characters per patch. The job skips files without patches and generated files such as snapshots and common lockfiles. Copilot suggestions can be incomplete or wrong. Missing explanations or a mismatch between the analyzed and published file lists fall back to rules.

## Maintenance

Keep both checkouts pinned to the trusted default-branch revision. Never check out PR code, run PR scripts or give the analysis job comment permissions. The publisher fetches the PR files independently and verifies the revision before writing. Large PRs may exceed the [GitHub files API](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files) or comment size limit. The guide then shows how many files are listed and links to the full diff.

Run `node --test .github/scripts/pr-review/*.test.cjs` locally. These tests use mock responses and make no GitHub or Copilot requests. To validate a deployment, open a small PR after the workflow is on the default branch. Push a second revision and confirm the same comment shows the new range. Check that completed workflows update CI without changing the range. Check both the rules-only path and an authorized Copilot run.
