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
