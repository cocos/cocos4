# Package checks

The interface workflow uses the PR's presets and checks for both engine revisions. Run locally from an initialized engine checkout with Node 18 or newer.

```sh
node --test tests/scripts/package-checks.test.cjs
node --max-old-space-size=4096 .github/workflows/package-size-check.js . ./package-for-compare
```

## Adding a build

Add an entry to [package-size-presets.js](../../.github/workflows/package-size-presets.js). Use a unique lowercase `name`, a report `group` and `title`, a ccbuild `platform` and a list of `features`. A feature selector may instead take `(availableFeatures, engineRoot)` to support different engine revisions. Specify `nativeCodeBundleMode`, `wasmCompressionMode` and `noDeprecatedFeatures` as needed.

The runner rebuilds `build-cc-out-<name>` under the output directory. Both revisions upload that directory and the report groups the resulting sizes automatically.

## Adding a module check

Add a CommonJS file ending in `.cjs` to this directory. The following example uses a hypothetical decoder.

```js
module.exports = {
    artifacts: [{
        enabled: ({ features, nativeCodeBundleMode }) =>
            features.includes('decoder') && nativeCodeBundleMode !== 'asmjs',
        files: [/^assets\/decoder-[^/]+\.wasm$/],
        markers: ['registerDecoder'],
    }],
    rejectedBuilds: [{
        platform: 'HTML5',
        features: ['decoder'],
        nativeCodeBundleMode: 'asmjs',
        error: /decoder requires WASM/,
    }],
};
```

Each rule receives the build options. When `enabled` returns true, every file pattern and every marker must match. When false, none may match. File patterns see relative paths with forward slashes. Markers are literal strings in any emitted JavaScript chunk. Choose stable identifiers that survive minification. Use separate rules for files and code if they ship under different conditions.

A rejected build runs in a temporary directory. If its features exist in the target engine, it must fail with the specified error. This lets older base revisions omit tests for unavailable features.
