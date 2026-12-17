import { resolve } from 'path';
import { StatsQuery } from '@cocos/ccbuild';

const engine = resolve(__dirname, '../..');
const v3 = 'physics-2d-box2d-v3';
const supported: StatsQuery.ConstantManager.PlatformType[] = [
    'HTML5', 'ANDROID', 'MAC', 'WINDOWS', 'LINUX', 'OHOS', 'WECHAT', 'BYTEDANCE',
];
const unsupported: StatsQuery.ConstantManager.PlatformType[] = [
    'IOS', 'OPEN_HARMONY', 'WECHAT_MINI_PROGRAM', 'ALIPAY', 'TAOBAO_MINIGAME', 'OPPO', 'VIVO',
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

test('Creator keeps v2 JS as the only default and offers v3 only on supported WASM targets', () => {
    const config = require('../../editor/engine-features/render-config.json');
    const { options } = config.features['physics-2d'];
    expect(Object.keys(options).filter((key) => options[key].default)).toEqual(['physics-2d-box2d']);
    expect(options[v3].envCondition.split(' || ')).toEqual(supported.map((platform) => '$' + platform));
    expect(options[v3].fallback).toBeUndefined();
});

test.each(legacy)('rejects explicit %s + v3 selections in either order', (backend) => {
    for (const features of [[backend, v3], [v3, backend]]) {
        expect(() => overrides('HTML5', features)).toThrow(/Box2D v3.*alone/);
        expect(() => overrides('HTML5', features, 'PREVIEW')).toThrow(/Box2D v3.*alone/);
        expect(() => overrides('WECHAT', features)).toThrow(/Box2D v3.*alone/);
    }
});

test.each(supported)('%s can build and preview v3 without including any v2 modules', (platform) => {
    expect(query.getUnitsOfFeatures([v3])).toEqual([v3, 'physics-2d-framework']);
    expectV3(overrides(platform, [v3]), true);
    expectV3(overrides(platform, [v3], 'PREVIEW'), true);
    expect(() => overrides(platform, [v3], 'BUILD', true)).toThrow(/requires WebAssembly/);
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
