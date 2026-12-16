# PR review guide

[The workflow](../../workflows/pr-review-guide.yml) posts one Chinese-language guide per non-draft PR. It refreshes that comment on new commits, reopen and ready-for-review events. It neither approves PRs nor runs or selects engine tests.

## Enable Copilot

The default guide groups files, lists changed symbols and line counts, links to diffs, and suggests review questions using rules. For explanations of intent and impact, first confirm that the organization permits [Copilot CLI in Actions](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli-in-actions). The organization pays for this usage.

Set the Actions **repository variable** `PR_REVIEW_COPILOT` under **Settings → Secrets and variables → Actions → Variables**.

| Value | Who can trigger Copilot |
| --- | --- |
| Unset | Nobody. Rules still run. |
| `trusted` | PR authors identified by GitHub as an owner, organization member or collaborator, including their forks. |
| `all` | Every PR author. External contributors can incur usage on each push. |

No PAT is needed. The analysis job sends filenames and patch excerpts to Copilot using the job token. It processes up to five batches of 20 files, prioritizing non-test files, with at most 1,600 characters per patch. The job skips files without patches, common lockfiles and minified JS. Copilot suggestions can be incomplete or wrong. Missing explanations fall back to rules.

## Maintenance

Keep both checkouts pinned to the trusted default-branch revision. Never check out PR code, run PR scripts or give the analysis job comment permissions. The publisher fetches the PR files independently and verifies the revision before writing. Large PRs may exceed the [GitHub files API](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files) or comment size limit. The guide then shows how many files are listed and links to the full diff.

Run `node --test .github/scripts/pr-review/guide.test.cjs` locally. These tests use mock responses and make no GitHub or Copilot requests. To validate a deployment, open a small PR after the workflow is on the default branch. Push a second revision and confirm the same comment updates to the latest SHA. Check both the rules-only path and an authorized Copilot run.
