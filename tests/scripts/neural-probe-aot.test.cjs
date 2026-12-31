const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { StatsQuery } = require('@cocos/ccbuild');

test('only JSB builds omit the embedded Web workers, even when the AOT caller passes no feature flags', async () => {
    const root = path.resolve(__dirname, '../..');
    const query = await StatsQuery.create(root);
    const source = path.join(root, 'cocos/gi/light-probe/neural/worker-source.ts');
    const stub = source.replace(/\.ts$/, '.jsb.ts');
    const names = file => [...fs.readFileSync(file, 'utf8').matchAll(/export const (\w+WorkerSource) = /g)]
        .map(match => match[1]).sort();
    assert.ok(names(source).length > 0);
    assert.deepEqual(names(stub), names(source));
    for (const [platform, mode, nativeBuild] of [
        ['OPEN_HARMONY', 'BUILD', true],
        ['ANDROID', 'BUILD', true],
        ['OPEN_HARMONY', 'PREVIEW', false],
        ['HTML5', 'BUILD', false],
        ['WECHAT', 'BUILD', false],
    ]) {
        const buildTimeConstants = query.constantManager.genBuildTimeConstants({ platform, mode, flags: {} });
        const overrides = query.evaluateModuleOverrides({ platform, mode, buildTimeConstants });
        const entry = Object.entries(overrides).find(([name]) => path.normalize(name) === source);
        assert.equal(entry && path.normalize(entry[1]), nativeBuild ? stub : undefined, `${platform} ${mode}`);
    }
});

test('OpenHarmony AOT keeps receiver types only for selected probe controllers without changing feature flags', async () => {
    const root = path.resolve(__dirname, '../..');
    const query = await StatsQuery.create(root);
    for (const [platform, mode, nativeTS] of [
        ['OPEN_HARMONY', 'BUILD', true],
        ['OPEN_HARMONY', 'PREVIEW', false],
        ['ANDROID', 'BUILD', false],
        ['HTML5', 'BUILD', false],
        ['WECHAT', 'BUILD', false],
    ]) {
        for (const [selected, needsTypes] of [
            [['base', '3d'], false],
            [['light-probe'], false],
            [['point-light-shadow'], false],
            [['neural-probes'], true],
            [['geometry-probes'], true],
            [['neural-probe-inference-only'], true],
            [['neural-probe-training'], true],
            [['neural-probe-inference-only', 'geometry-probes'], true],
        ]) {
            // ccbuild 2.3.24's TS builder sees intrinsicFlags but not feature overrideConstants.
            const flags = { STRIP_PROBE_SOLVER: false };
            const constants = query.constantManager.genBuildTimeConstants({ platform, mode, flags });
            const buildTimeConstants = { ...constants, ...query.getIntrinsicFlagsOfFeatures(selected) };
            const overrides = query.evaluateModuleOverrides({ platform, mode, buildTimeConstants });
            const replacement = name => Object.entries(overrides).find(([file]) =>
                path.normalize(file) === path.join(root, 'cocos', name))?.[1];
            const context = [platform, mode, ...selected].join(' ');
            for (const key of ['USE_RUNTIME_PROBES', 'STRIP_PROBE_SOLVER', 'PROBE_INFERENCE_ONLY']) {
                assert.equal(buildTimeConstants[key], constants[key], context);
            }
            const receiver = replacement('render-scene/scene/runtime-probe-receiver.ts');
            const shadow = replacement('rendering/shadow/point/point-shadow-field.ts');
            assert.equal(path.basename(receiver || '') === 'model-receivers.jsb.ts', nativeTS, context);
            assert.equal(path.basename(shadow || '') === 'point-shadow-field.jsb.ts', nativeTS, context);
            if (nativeTS) {
                const probes = replacement('gi/light-probe/receivers/probe-receivers.ts');
                assert.equal(probes && path.basename(probes), needsTypes ? undefined : 'probe-receivers-empty.ts', context);
            }
        }
    }
});
