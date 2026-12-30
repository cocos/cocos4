# Empty 2D mini-game package check

The Web Interface check builds the PR base commit and the PR merge commit on separate Windows runners. Both use the merge commit's `scene-2d.scene`, measurement scripts and release settings. Each platform uses a fresh project. Compare changes within each platform because platform plugins can add different startup files.

## Enable the check

Set both GitHub Actions **repository variables**. Leaving either unset skips the Windows jobs and adds a “Not measured” note to the existing size report.

| Variable | Value |
| --- | --- |
| `MINIGAME_SIZE_CLI_URL` | Public HTTPS URL of a versioned Windows Node CLI ZIP approved for use on public PRs. |
| `MINIGAME_SIZE_CLI_SHA256` | The trusted SHA-256 digest of that exact ZIP, 64 hexadecimal digits. |

The archive must work without login and include its dependencies, the WeChat, Douyin and Taobao mini-game plugins, `dist/cli.js` and `packages/engine-compiler/dist/index.js` (CLI 0.2.0-beta.4 API). These paths can be at the archive root or inside one top-level directory. The CLI must accept `--engine-path`. Keep credentials, signed URLs and private SDKs out of this PR workflow.

## Read the report

Sizes are sums of file lengths in bytes before vendor compilation, compression or upload. Platform developer tools may report different sizes.

- **Main package** excludes the subpackage directories declared by `game.json`.
- **Engine** counts files under `cocos-js/` including any WASM there. Platform adapters and startup scripts outside that directory count toward the package only.
- **Total** includes the main package and all local subpackages. Engine files are already included. With no subpackages, main and total are equal.

The check excludes hidden entries, source maps, the top-level `remote/` directory and the build and IDE metadata listed in `measure.cjs`. An unavailable or inconsistent build gives `N/A` for the affected comparison. Look in the Windows job logs for the platform name. Only numeric results are uploaded.

## Reproduce

Run `node --test .github/scripts/mini-game-size/*.test.cjs` for the fixture tests. No SDK is needed for them.

For real builds, prepare two engine checkouts using the external dependency and engine setup steps in `web-interface-check.yml`. From a separate workspace containing the shared PR checkout in `checks/`, run the following in Bash with Node 22.17.0 and `CLI_ROOT` pointing to the unpacked CLI.

```bash
for target in base head; do
  PATH="$PWD/$target/node_modules/.bin:$PATH" NODE_OPTIONS=--max-old-space-size=6144 \
    node checks/.github/scripts/mini-game-size/build.cjs "$target" "$CLI_ROOT" "artifacts/mini-game-size-$target"
done
node checks/.github/scripts/mini-game-size/report.cjs artifacts
```
