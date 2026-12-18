const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function resolvePresets (presets, available, engineRoot) {
    const names = new Set();
    return presets.map((preset) => {
        const { name, platform, title, group } = preset;
        // The build empties this directory before writing the new package.
        assert.ok(typeof name === 'string' && /^[a-z0-9_-]+$/.test(name), `Invalid package name: ${name}`);
        assert.ok(!names.has(name), `Duplicate package name: ${name}`);
        names.add(name);
        assert.ok(platform && title && group, `Incomplete package preset: ${name}`);
        const features = typeof preset.features === 'function'
            ? preset.features(available, engineRoot) : preset.features;
        // ccbuild treats an empty list as a request for all features.
        assert.ok(Array.isArray(features) && features.length && features.every((f) => typeof f === 'string' && f.trim()),
            `Invalid features for package: ${name}`);
        return { ...preset, features };
    });
}

function loadChecks (directory) {
    return fs.readdirSync(directory).filter((name) => name.endsWith('.cjs')).sort().map((name) => {
        const { artifacts = [], rejectedBuilds = [] } = require(path.resolve(directory, name));
        assert.ok(artifacts.length || rejectedBuilds.length, `Empty package check: ${name}`);
        return { name, artifacts, rejectedBuilds };
    });
}

async function checkRejectedBuilds (engine, available, checks, build) {
    for (const { name, rejectedBuilds } of checks) {
        for (const { error, ...options } of rejectedBuilds) {
            // The PR's checks also run against the base engine, which may predate a feature.
            if (!options.features.every((feature) => available.includes(feature))) continue;
            assert.ok(error instanceof RegExp, `${name} must specify an expected error`);
            const out = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cc-rejected-'));
            try {
                await assert.rejects(async () => build({
                    ...options, engine, out, mode: 'BUILD', moduleFormat: 'system',
                }), error, `${name}: expected ${options.platform} build to fail with ${error}`);
            } finally {
                await fs.promises.rm(out, { recursive: true, force: true });
            }
        }
    }
}

async function collectFiles (dir, prefix = '', files = []) {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
        const file = prefix + entry.name;
        if (entry.isDirectory()) await collectFiles(path.join(dir, entry.name), file + '/', files);
        else if (entry.isFile()) files.push(file);
    }
    return files;
}

async function checkArtifacts (out, options, checks) {
    const files = await collectFiles(out);
    assert.ok(files.length, `Empty package: ${out}`);
    const markers = new Set();
    const assertions = [];
    for (const { name, artifacts } of checks) {
        for (const rule of artifacts) {
            const expected = rule.enabled(options);
            const context = `${name} in ${out}`;
            assert.equal(typeof expected, 'boolean', `${context}: enabled must return a boolean`);
            assert.ok(rule.files?.length || rule.markers?.length, `${context}: no files or markers`);
            const message = `${context} must ${expected ? 'include' : 'exclude'}`;
            for (const pattern of rule.files ?? []) {
                assert.ok(pattern instanceof RegExp && !pattern.global && !pattern.sticky, `Invalid file pattern: ${pattern}`);
                assert.equal(files.some((file) => pattern.test(file)), expected, `${message} ${pattern}`);
            }
            assert.ok(rule.markers === undefined || Array.isArray(rule.markers), `${context}: invalid markers`);
            for (const marker of rule.markers ?? []) {
                assert.ok(typeof marker === 'string' && marker.length, `${context}: invalid marker`);
                markers.add(marker);
                assertions.push({ marker, expected, message });
            }
        }
    }
    // Read each chunk once, even when several modules share the same package.
    for (const file of files) {
        if (!markers.size) break;
        if (!/\.[cm]?js$/.test(file)) continue;
        const text = await fs.promises.readFile(path.join(out, file), 'utf8');
        for (const marker of markers) {
            if (text.includes(marker)) markers.delete(marker);
        }
    }
    for (const { marker, expected, message } of assertions) {
        assert.equal(!markers.has(marker), expected, `${message} JS marker "${marker}"`);
    }
}

module.exports = { resolvePresets, loadChecks, checkRejectedBuilds, checkArtifacts };
