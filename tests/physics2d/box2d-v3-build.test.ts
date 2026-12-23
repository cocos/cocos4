import { resolve } from 'path';
import { StatsQuery } from '@cocos/ccbuild';

const engine = resolve(__dirname, '../..');
const v3 = 'physics-2d-box2d-v3';
const legacyDefault = 'physics-2d-legacy-default';
const native: StatsQuery.ConstantManager.PlatformType[] = [
    'ANDROID', 'IOS', 'MAC', 'WINDOWS', 'LINUX', 'OHOS', 'OPEN_HARMONY',
];
const wasm: StatsQuery.ConstantManager.PlatformType[] = ['HTML5', 'WECHAT', 'BYTEDANCE'];
const unsupported: StatsQuery.ConstantManager.PlatformType[] = [
    'WECHAT_MINI_PROGRAM', 'ALIPAY', 'TAOBAO_MINIGAME', 'OPPO', 'VIVO',
];
const legacy = ['physics-2d-builtin', 'physics-2d-box2d', 'physics-2d-box2d-wasm', 'physics-2d-box2d-jsb'];
const stripped = [
    ['exports/physics-2d-box2d-v3.ts', 'cocos/physics-2d/box2d-v3/disabled.ts'],
    ...['box2d-v3-support', 'components/colliders/capsule-collider-2d', 'box2d-v3-options']
        .map((name) => {
            const path = `cocos/physics-2d/framework/${name}`;
            return [`${path}.ts`, `${path}-disabled.ts`];
        }),
];
let query: StatsQuery;

beforeAll(async () => {
    query = await StatsQuery.create(engine);
});

function overrides (
    platform: StatsQuery.ConstantManager.PlatformType,
    features: string[],
    mode: StatsQuery.ConstantManager.ModeType = 'BUILD',
    asmOnly = false,
): Record<string, string> {
    const buildTimeConstants = {
        ...query.getIntrinsicFlagsOfFeatures(features),
        ...query.constantManager.genBuildTimeConstants({ mode, platform, flags: asmOnly ? { NATIVE_CODE_BUNDLE_MODE: 0 } : {} }),
    };
    return query.evaluateModuleOverrides({ mode, platform, buildTimeConstants });
}

function expectV3 (mapping: Record<string, string>, enabled: boolean): void {
    for (const [source, replacement] of stripped) {
        expect(mapping[resolve(engine, source)]).toBe(enabled ? undefined : resolve(engine, replacement));
    }
}

test('Creator keeps v2 JS as the only default and enables the v3 native library only for v3', () => {
    const config = jest.requireActual('../../editor/engine-features/render-config.json');
    const options = config.features['physics-2d'].options as Record<string, {
        default?: boolean; envCondition?: string; cmakeConfig?: string; fallback?: string;
    }>;
    expect(Object.keys(options).filter((key) => options[key].default)).toEqual(['physics-2d-box2d']);
    expect(options[v3].envCondition?.split(' || ')).toEqual(['$HTML5', '$NATIVE', '$WECHAT', '$BYTEDANCE']);
    expect(options[v3].cmakeConfig).toBe('USE_BOX2D_V3');
    expect(options['physics-2d-box2d-jsb'].cmakeConfig).toBe('USE_BOX2D_JSB');
    expect(query.getUnitsOfFeatures([v3])).toEqual([v3, 'physics-2d-framework']);
    expect(options[v3].fallback).toBeUndefined();
    expect(options).not.toHaveProperty(legacyDefault);
    for (const backend of Object.keys(options)) {
        const selected = ['base', '2d', 'physics-2d-framework', backend];
        expectV3(overrides('ANDROID', selected), backend === v3);
        expectV3(overrides('HTML5', selected, 'PREVIEW'), backend === v3);
    }
});

test.each(legacy)('rejects explicit %s + v3 selections in either order', (backend) => {
    for (const features of [[backend, v3], [v3, backend]]) {
        expect(() => overrides('HTML5', features)).toThrow(/Box2D v3.*alone/);
        expect(() => overrides('HTML5', features, 'PREVIEW')).toThrow(/Box2D v3.*alone/);
        expect(() => overrides('WECHAT', features)).toThrow(/Box2D v3.*alone/);
    }
});

test.each([...native, ...wasm])('%s selects the correct v3 loader in builds and previews', (platform) => {
    const loader = resolve(engine, 'cocos/physics-2d/box2d-v3/loader.ts');
    const jsb = resolve(engine, 'cocos/physics-2d/box2d-v3/loader.jsb.ts');
    for (const mode of ['BUILD', 'PREVIEW'] as const) {
        const mapping = overrides(platform, [v3], mode);
        expectV3(mapping, true);
        if (native.includes(platform)) {
            expect(mapping[loader]).toBe(jsb);
            expect(overrides(platform, [v3], mode, true)[loader]).toBe(jsb);
        } else {
            expect(mapping[loader]).toBeUndefined();
            expect(() => overrides(platform, [v3], mode, true)).toThrow(/requires WebAssembly/);
        }
    }
    expect(() => overrides(platform, [v3, 'physics-2d-box2d-jsb'])).toThrow(/alone/);
    expectV3(overrides(platform, query.getFeatures()), false);
});

test.each(unsupported)('%s refuses v3 without a silent fallback to v2', (platform) => {
    expect(() => overrides(platform, [v3])).toThrow(/Box2D v3 is not supported/);
    expect(() => overrides(platform, [v3], 'PREVIEW')).toThrow(/Box2D v3 is not supported/);
    expectV3(overrides(platform, ['physics-2d-box2d']), false);
});

test('legacy selections strip the backend and its optional framework code', () => {
    for (const backend of legacy) {
        expectV3(overrides('HTML5', [backend]), false);
        expectV3(overrides('HTML5', [backend], 'PREVIEW'), false);
    }
    expectV3(overrides('WECHAT', ['physics-2d-box2d-wasm']), false);
    expectV3(overrides('ANDROID', ['physics-2d-box2d-jsb']), false);
    expectV3(overrides('HTML5', legacy), false);
    expectV3(overrides('HTML5', ['physics-2d-framework']), false);
});

// getFeatures() includes new entries even when an existing project's exclusion list predates v3.
// A module-free feature keeps enumeration on the legacy path without guessing which backends were excluded.
test('enumerating features preserves all subsets of the old backends', () => {
    const all = query.getFeatures();
    expect(all).toContain(legacyDefault);
    expect(query.getUnitsOfFeatures([legacyDefault])).toEqual([]);
    expectV3(overrides('HTML5', all, 'EDITOR'), true);
    for (let mask = 0; mask < (1 << legacy.length); ++mask) {
        const excluded = legacy.filter((_, i) => (mask & (1 << i)) !== 0);
        const features = all.filter((name) => !excluded.includes(name));
        const kept = legacy.filter((name) => !excluded.includes(name));
        for (const mode of ['BUILD', 'PREVIEW'] as const) {
            expectV3(overrides('HTML5', features, mode, true), false);
            expectV3(overrides('WECHAT', features, mode), false);
            expectV3(overrides('ANDROID', features, mode), false);
            expectV3(overrides('ALIPAY', features, mode), false);
            if (kept.length) {
                expect(() => overrides('HTML5', [v3, ...kept], mode)).toThrow(/Select Box2D v3 alone/);
            }
        }
    }
});

test('custom builds can explicitly replace the enumerated 2D defaults with v3', () => {
    const features = query.getFeatures().filter((name) => !name.startsWith('physics-2d-'));
    features.push(v3);
    expectV3(overrides('HTML5', features), true);
    expectV3(overrides('ANDROID', features, 'PREVIEW'), true);
});
