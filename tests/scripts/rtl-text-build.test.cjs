// Run with node --test tests/scripts/rtl-text-build.test.cjs, which `npm test` does.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { buildEngine } = require('@cocos/ccbuild');

const engine = path.resolve(__dirname, '../..');
const ui = ['base', 'gfx-webgl', '2d', 'rich-text', 'ui', 'graphics', 'mask'];
const modules = ['text-characters', 'text-direction', 'text-bidi', 'text-joining', 'text-layout-rtl', 'rich-text-rtl'];
const platforms = ['HTML5', 'WECHAT'];
// The commit the rtl-text work is based on: the engine before the rtl-text work (the Arabic development before it).
// The shared code the feature leaves in a build without it is measured against a build of that commit made in the
// same environment, so that changes of the toolchain (Babel, PAL, ccbuild and the like) move both builds together.
const baselineCommit = process.env.RTL_TEXT_BASELINE || '8ba1f3ac2e75ba3f47e858fa56e2825b2eb94322';
// The shared code the feature keeps in a build without it has to stay within this budget of the baseline.
const maxSharedOverhead = { bytes: 4000, gzip: 1500 };
// What enabling the feature adds has to stay within these bounds.
const featureCost = { minBytes: 36000, maxBytes: 46000, minGzip: 14000, maxGzip: 18000 };

function sizeOf(out) {
    const { sources } = JSON.parse(fs.readFileSync(path.join(out, 'cc.js.map'), 'utf8'));
    const code = fs.readFileSync(path.join(out, 'cc.js'), 'utf8');
    return { bytes: Buffer.byteLength(code), gzip: gzipSync(code).length, sources, code };
}

async function build(source, out, platform, features) {
    const result = await buildEngine({
        engine: source, out, platform, mode: 'BUILD', moduleFormat: 'system',
        compress: true, sourceMap: true, features,
    });
    assert.ok(!result.hasCriticalWarns);
    return sizeOf(out);
}

// Links the files the build of this checkout generates in place, which the baseline worktree does not have.
function linkBuildInputs(source) {
    for (const name of ['node_modules', 'pal', 'native/external']) {
        const from = path.join(engine, name);
        assert.ok(fs.existsSync(from), `${from} is missing; run npm install and download the external libraries first`);
        fs.symlinkSync(from, path.join(source, name), process.platform === 'win32' ? 'junction' : 'dir');
    }
    for (const name of ['DebugInfos.json', '@types/consts.d.ts']) {
        const from = path.join(engine, name);
        assert.ok(fs.existsSync(from), `${from} is missing; run npm install first`);
        const to = path.join(source, name);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
    }
}

function removeBaseline(source) {
    if (!source) {
        return;
    }
    try {
        execFileSync('git', ['worktree', 'remove', '--force', '--force', source], { cwd: engine, stdio: 'ignore' });
    } catch {
        fs.rmSync(source, { recursive: true, force: true });
    }
}

function baselineSource(root) {
    const source = path.join(root, 'baseline');
    try {
        execFileSync('git', ['worktree', 'add', '--detach', source, baselineCommit], { cwd: engine, stdio: 'pipe' });
    } catch (error) {
        const detail = error.stderr ? error.stderr.toString() : error.message;
        throw new Error(`The baseline commit ${baselineCommit} is not in this clone. Fetch it or set RTL_TEXT_BASELINE: ${detail}`);
    }
    try {
        linkBuildInputs(source);
    } catch (error) {
        removeBaseline(source);
        throw error;
    }
    return source;
}

function checkRtlModules(buildResult, enabled) {
    for (const name of modules) {
        assert.equal(buildResult.sources.some(source => source.endsWith('/' + name + '.ts')), enabled, name);
    }
    // The public Label API stays in both bundles. Private layout state should disappear entirely.
    for (const field of ['tokenRuns', 'drawnFromEnd', 'needsShaping', 'styleRunId', '_currentLineDirectionState', '_linesRtl']) {
        assert.equal(buildResult.code.includes(field), enabled, field);
    }
    if (!enabled) {
        // The DOM EditBox path can be absent even when RTL is enabled on mini games.
        assert.ok(!buildResult.code.includes('_textLabelDirection'));
        assert.ok(!buildResult.sources.some(source => source.endsWith('/rich-text-rtl-empty.ts')));
        // The fallback word classifier and the legacy English helpers still share the long character class; the
        // legacy word pattern keeps its shorter class for the ordinary text it lays out.
        assert.equal(buildResult.code.split('áàảạãă').length - 1, 1);
    }
}

test('rtl-text leaves only its shared overhead in a release build', async (t) => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cc-rtl-build-'));
    let baseline = null;
    try {
        baseline = baselineSource(root);
        for (const platform of platforms) {
            const baselineBuild = await build(baseline, path.join(root, `${platform}-baseline`), platform, [...ui]);
            const off = await build(engine, path.join(root, `${platform}-off`), platform, [...ui]);
            const on = await build(engine, path.join(root, `${platform}-on`), platform, [...ui, 'rtl-text']);
            checkRtlModules(off, false);
            checkRtlModules(on, true);
            const shared = { bytes: off.bytes - baselineBuild.bytes, gzip: off.gzip - baselineBuild.gzip };
            const feature = { bytes: on.bytes - off.bytes, gzip: on.gzip - off.gzip };
            const total = { bytes: on.bytes - baselineBuild.bytes, gzip: on.gzip - baselineBuild.gzip };
            t.diagnostic(JSON.stringify({
                platform,
                baseline: { bytes: baselineBuild.bytes, gzip: baselineBuild.gzip },
                off: { bytes: off.bytes, gzip: off.gzip },
                on: { bytes: on.bytes, gzip: on.gzip },
                shared, feature, total,
            }));
            assert.ok(off.bytes < on.bytes && off.gzip < on.gzip, `${platform} rtl-text does not grow the bundle`);
            assert.ok(shared.bytes <= maxSharedOverhead.bytes, `${platform} shared code grows ${shared.bytes} bytes beyond the baseline`);
            assert.ok(shared.gzip <= maxSharedOverhead.gzip, `${platform} shared code grows ${shared.gzip} gzip bytes beyond the baseline`);
            assert.ok(feature.bytes >= featureCost.minBytes, `${platform} rtl-text saves only ${feature.bytes} bytes`);
            assert.ok(feature.bytes <= featureCost.maxBytes, `${platform} rtl-text costs ${feature.bytes} bytes`);
            assert.ok(feature.gzip >= featureCost.minGzip, `${platform} rtl-text saves only ${feature.gzip} gzip bytes`);
            assert.ok(feature.gzip <= featureCost.maxGzip, `${platform} rtl-text costs ${feature.gzip} gzip bytes`);
        }
    } finally {
        removeBaseline(baseline);
        fs.rmSync(root, { recursive: true, force: true });
    }
});
