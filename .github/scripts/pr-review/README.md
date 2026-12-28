# PR review guide

[The workflow](../../workflows/pr-review-guide.yml) posts one Chinese-language guide per non-draft PR. It refreshes that comment on new commits, reopen and ready-for-review events. It neither approves PRs nor runs or selects engine tests.

## Trigger and permissions

The [PR request](../../workflows/pr-review-request.yml) runs on `pull_request` with no token permissions, checkout or artifacts. Its successful completion triggers the guide on the default branch through `workflow_run`. The guide checks the workflow identity and resolves the current PR from GitHub using its source repository, branch and head SHA. Ambiguous fork matches and drafts are skipped. The publisher checks the revision again before writing. No exception to the public repository policy for `pull_request_target` is needed.

The guide must be present on the default branch before it can publish. If GitHub requires approval for a fork workflow, the request must run first. A successful request alone only confirms that the signal was sent.

## Review without Copilot

- The first guide covers the full PR. Later guides compare the last **published guide** to the new head, independently of any individual's review status. Repeating an event for the same head preserves the comparison range. File links open the comparison, including changes reverted since the last guide. The full PR is always linked.
- A new base SHA, changed target or source, rewritten history, missing cursor, failed comparison or [300-file comparison limit](https://docs.github.com/en/rest/commits/commits#compare-two-commits) falls back to the full PR. Only the marked GitHub Actions bot comment can supply the previous revision.
- Path rules separate implementation, interfaces and configuration, replacement modules, tests and examples, assets and documentation, and generated files including snapshots. Questions link related changed files, such as a script pipeline, its native counterpart and a rendering test. These are review suggestions. They do not establish coverage.
- The guide links to the PR's native **GitHub Checks** page. Only the PR review request triggers publication. Other CI runs and CCTest replies do not refresh the guide.

## Enable Copilot

The default guide groups files, lists changed symbols and line counts, links to diffs, and suggests review questions using rules. For explanations of intent and impact, first confirm that the organization permits [Copilot CLI in Actions](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli-in-actions). The organization pays for this usage.

Set the Actions **repository variable** `PR_REVIEW_COPILOT` under **Settings → Secrets and variables → Actions → Variables**.

| Value | Who can trigger Copilot |
| --- | --- |
| Unset | Nobody. Rules still run. |
| `trusted` | PR authors identified by GitHub as an owner, organization member or collaborator, including their forks. |
| `all` | Every PR author. External contributors can incur usage on each push. |

No PAT is needed. The analysis job sends filenames and patch excerpts from the review range to Copilot using the job token. It processes up to five batches of 20 files, prioritizing implementation and configuration, with at most 1,600 characters per patch. The job skips files without patches and generated files such as snapshots and common lockfiles. Copilot suggestions can be incomplete or wrong. Missing explanations or a mismatch between the analyzed and published file lists fall back to rules.

### Repeated events and sensitive content

The guide reuses a successful bot comment when the PR revision, comparison range, files, patches and comment text still match. A hidden digest marks completion only when every requested batch provided at least one usable explanation. Repeated events can still run setup, but skip model calls and leave the comment intact, even if CLI installation fails. A new review range, edited or deleted comment, rules-only result or failed batch allows a fresh analysis. A retry of an incomplete review can repeat earlier batches.

Before creating the file list and excerpts for Copilot, the script checks current and previous paths and the entire patch supplied by GitHub, including deleted lines. It excludes suspected credentials, private keys, sensitive configuration files and matching patches. It also drops suspicious summaries, explanations and questions before passing them to the publisher. The publisher repeats the checks and links withheld files without quoting sensitive details. These heuristics can miss custom formats and can hide safe content. Keep credentials out of commits.

## Diagnose Copilot fallbacks

Look for `PR review Copilot` in the `explain` job. If the variable is unset, the whole job is skipped. An ineligible author in trusted mode skips installation. The publisher runs independently of the AI result and uses rules for any missing explanation.

| Log field | Meaning |
| --- | --- |
| `stage=authorize` or `stage=select` | No eligible PR, author or patch for the current review. |
| `stage=select status=skipped reason=already-published` | The existing bot guide already covers this review. No model request was sent. |
| `stage=install` | npm installed the pinned CLI or reported an installation problem. |
| `stage=cli` | A batch failed during invocation. `policy` indicates an explicit policy message. `access-denied` alone cannot identify the organization setting. |
| `stage=json` or `stage=validate` | The response was empty, malformed or had no usable file explanations. Valid file counts are logged per batch. |
| `stage=analysis` | An unexpected error prevented analysis. |

Diagnostics use fixed categories, numeric batch and result counts, and bounded process exit codes. They never echo npm or CLI output, errors, prompts, diffs or tokens. The PR comment contains no diagnostic data.

## Maintenance

Keep both checkouts pinned to the trusted default-branch revision. Never check out PR code, run PR scripts or give the analysis job comment permissions. The publisher fetches the PR files independently and verifies the revision before writing. Large PRs may exceed the [GitHub files API](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files) or comment size limit. The guide then shows how many files are listed and links to the full diff.

Run `node --test .github/scripts/pr-review/*.test.cjs` locally. These tests use mock responses and make no GitHub or Copilot requests. To validate a deployment, open a small PR after the workflow is on the default branch. Push a second revision and confirm the same comment shows the new range and links to Checks. Verify that other completed workflows leave it unchanged. Check both the rules-only path and an authorized Copilot run.
