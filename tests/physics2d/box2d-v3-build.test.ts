import { resolve } from 'path';
import { StatsQuery } from '@cocos/ccbuild';

const engine = resolve(__dirname, '../..');
const v3 = 'physics-2d-box2d-v3';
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
    ...['box2d-v3-support', 'components/colliders/capsule-collider-2d', 'components/joints/joint-2d-base']
        .map((name) => {
            const path = 'cocos/physics-2d/framework/' + name;
            return [path + '.ts', path + '-disabled.ts'];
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
    const config = require('../../editor/engine-features/render-config.json');
    const { options } = config.features['physics-2d'];
    expect(Object.keys(options).filter((key) => options[key].default)).toEqual(['physics-2d-box2d']);
    expect(options[v3].envCondition.split(' || ')).toEqual(['$HTML5', '$NATIVE', '$WECHAT', '$BYTEDANCE']);
    expect(options[v3].cmakeConfig).toBe('USE_BOX2D_V3');
    expect(options['physics-2d-box2d-jsb'].cmakeConfig).toBe('USE_BOX2D_JSB');
    expect(query.getUnitsOfFeatures([v3])).toEqual([v3, 'physics-2d-framework']);
    expect(options[v3].fallback).toBeUndefined();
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

test('full feature enumeration preserves legacy packages including platform-filtered lists without JSB', () => {
    const all = query.getFeatures();
    const web = all.filter((name) => name !== 'physics-2d-box2d-jsb');
    for (const features of [all, web]) {
        expectV3(overrides('HTML5', features), false);
        expectV3(overrides('HTML5', features, 'BUILD', true), false);
        expectV3(overrides('WECHAT', features), false);
        expectV3(overrides('ANDROID', features), false);
    }
    expectV3(overrides('HTML5', all, 'EDITOR'), true);
    expect(() => overrides('HTML5', [v3, 'physics-2d-box2d', 'physics-2d-box2d-wasm'])).toThrow(/alone/);
});
