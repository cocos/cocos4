# Empty 2D mini-game package check

The Web Interface check resolves the first parent of the tested PR merge commit once. Both the original API and size checks and the mini-game checks compare that parent with the same merge commit. The two mini-game builds run on separate Windows runners. Both use the merge commit's `scene-2d.scene`, measurement scripts and release settings. Each platform uses a fresh project. Compare changes within each platform because platform plugins can add different startup files.

## Select the Windows Node CLI

By default, one Ubuntu job reads [latest-win.json](https://download.cocos.org/CocosSDK/latest-win.json) once per workflow run. The CLI release process updates this manifest after validation. The resolver accepts only the versioned Windows x64 Node CLI ZIP on the Cocos CDN. Both Windows jobs receive the same URL, retry interrupted transfers up to twice and verify the same SHA-256 before extraction. A release during the comparison cannot switch one side to another CLI.

To pin a specific release or work around a CDN manifest outage, set **both** GitHub Actions repository variables. A manual pin takes precedence and bypasses the manifest request. Clear **both** to resume automatic updates. Fork pull requests may receive neither variable. Those runs use the public manifest.

| Variable | Value |
| --- | --- |
| `MINIGAME_SIZE_CLI_URL` | Public HTTPS URL of a versioned Windows Node CLI ZIP approved for use on public PRs. |
| `MINIGAME_SIZE_CLI_SHA256` | The trusted SHA-256 digest of that exact ZIP, 64 hexadecimal digits. |

An incomplete or invalid override, missing manifest or invalid manifest skips the Windows builds. The existing PR report still includes the original measurements and explains why mini-games were not measured.

The archive must work without login and include its dependencies, the WeChat, Douyin and Taobao mini-game plugins, `dist/cli.js` and `packages/engine-compiler/dist/index.js` (CLI 0.2.0-beta.4 API). These paths can be at the archive root or inside one top-level directory. The CLI must accept `--engine-path`. Keep credentials, signed URLs and private SDKs out of this PR workflow.

## Read the report

The report shows the CLI source, the version and build timestamp for standard Cocos ZIP names, and the first 12 characters of the digest to distinguish builds of the same version.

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
