# Empty 2D mini-game package check

The Web Interface check resolves the first parent of the tested PR merge commit once. Both the original API and size checks and the mini-game checks compare that parent with the same merge commit. The two mini-game builds run on separate Windows runners. For PR checks, both use the merge commit's `scene-2d.scene`, measurement scripts and release settings. Each platform uses a fresh project. Compare changes within each platform because platform plugins can add different startup files.

## Choose the platform

The PR check builds WeChat only. The existing five rows and interface diff stay in the same report. After the command workflow lands on the default branch, a reviewer with write access can post one of these standalone comments on an open PR.

| PR comment | Extra check |
| --- | --- |
| `@cocos-robot run douyin package size` | Douyin |
| `@cocos-robot run taobao package size` | Taobao |

A new comment compares only the requested platform. It uses scripts and a scene from the default branch, verifies the test merge against the current base and head, and runs both builds with read-only permissions. A separate job posts the numbers in a new comment if the PR still has the same base and head. It leaves the original WeChat report alone. If the test merge is unavailable, resolve the conflict or wait for GitHub to refresh it, then repeat the command.

## Select the Windows Node CLI

Both Windows jobs use the same public Windows x64 Node CLI. [resolve-cli.cjs](./resolve-cli.cjs) pins the versioned ZIP URL and SHA-256. A new CLI release does not change the comparison. To upgrade the default, verify the new ZIP and all three plugins, then update the URL and digest together. Each job retries interrupted downloads up to twice and verifies the digest before extraction.

To override the default for runs that receive repository variables, set **both** GitHub Actions variables below. Clear **both** to restore the default. Fork PRs without access to the variables use the pinned release.

| Variable | Value |
| --- | --- |
| `MINIGAME_SIZE_CLI_URL` | Public HTTPS URL of a versioned Windows Node CLI ZIP approved for use on public PRs. |
| `MINIGAME_SIZE_CLI_SHA256` | The trusted SHA-256 digest of that exact ZIP, 64 hexadecimal digits. |

An incomplete or invalid override skips the Windows builds. The existing PR report still includes the original measurements and explains why mini-games were not measured.

The archive must work without login and include its dependencies, the WeChat, Douyin and Taobao mini-game plugins, `dist/cli.js` and `packages/engine-compiler/dist/index.js` (CLI 0.2.0-beta.4 API). These paths can be at the archive root or inside one top-level directory. The CLI must accept `--engine-path`. Keep credentials, signed URLs and private SDKs out of this PR workflow.

## Reuse the CLI

The Windows jobs restore only `cli.zip`, keyed by the exact SHA-256. A hit still requires checksum verification. A miss or invalid ZIP falls back to the public download. On a miss, the base job saves the verified archive before extracting it. Cache errors do not block a verified download.

On a change to the default pin in `v4.0.0`, a trusted push job warms the shared default archive. GitHub restricts a cache saved by a pull request to that PR. Comment builds can read the default branch cache and never save one. No engine builds or measurements are cached.

## Read the report

The report shows the CLI source, the version and build timestamp for standard Cocos ZIP names, and the first 12 characters of the digest to distinguish builds of the same version.

Sizes are sums of file lengths in bytes before vendor compilation, compression or upload. Platform developer tools may report different sizes.

- **Main package** excludes the subpackage directories declared by `game.json`.
- **Engine** counts files under `cocos-js/` including any WASM there. Platform adapters and startup scripts outside that directory count toward the package only.
- **Total** includes the main package and all local subpackages. Engine files are already included. With no subpackages, main and total are equal.

The check excludes hidden entries, source maps, the top-level `remote/` directory and the build and IDE metadata listed in `measure.cjs`. An unavailable or inconsistent build gives `N/A` for the affected comparison. Look in the Windows job logs for the platform name. Only numeric results are uploaded.

## Reproduce

The Web npm test workflow runs `node --test .github/scripts/mini-game-size/*.test.cjs` after Node setup. Run the same command locally with Bash and `sha256sum` to cover the external version and CLI cache tests. No SDK or npm install is needed.

For real builds, prepare two engine checkouts using the external dependency and engine setup steps in `web-mini-game-size.yml`. From a separate workspace containing the shared PR checkout in `checks/`, run the following in Bash with Node 22.17.0 and `CLI_ROOT` pointing to the unpacked CLI.

Each build removes its previous `sizes.json` before compiling the engine. If either engine fails to compile, the subshell stops before generating a comparison.

```bash
(
  set -e
  export MINIGAME_PLATFORM=wechat  # or douyin, taobao
  for target in base head; do
    PATH="$PWD/$target/node_modules/.bin:$PATH" NODE_OPTIONS=--max-old-space-size=6144 \
      node checks/.github/scripts/mini-game-size/build.cjs "$target" "$CLI_ROOT" "artifacts/mini-game-size-$target"
  done
  node checks/.github/scripts/mini-game-size/report.cjs artifacts
)
```
