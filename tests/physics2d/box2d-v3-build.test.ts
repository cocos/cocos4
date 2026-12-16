import { resolve } from 'path';
import { StatsQuery } from '@cocos/ccbuild';

const engine = resolve(__dirname, '../..');
const v3 = 'physics-2d-box2d-v3';
const entry = resolve(engine, 'cocos/physics-2d/box2d-v3/instantiate.ts');
const unsupported = resolve(engine, 'cocos/physics-2d/box2d-v3/instantiate-unsupported.ts');
let query: StatsQuery;

beforeAll(async () => {
    query = await StatsQuery.create(engine);
});

function overrides (
    platform: StatsQuery.ConstantManager.PlatformType,
    features: string[],
    mode: StatsQuery.ConstantManager.ModeType = 'BUILD',
): Record<string, string> {
    const buildTimeConstants = {
        ...query.getIntrinsicFlagsOfFeatures(features),
        ...query.constantManager.genBuildTimeConstants({ mode, platform, flags: {} }),
    };
    return query.evaluateModuleOverrides({ mode, platform, buildTimeConstants });
}

test('non-Web builds cannot remove their only 2D backend', () => {
    expect(() => overrides('WECHAT', [v3])).toThrow(/Box2D v3/);
    expect(() => overrides('WECHAT', [v3, 'physics-2d-box2d-jsb'])).toThrow(/Box2D v3/);
    expect(() => overrides('ANDROID', [v3])).toThrow(/Box2D v3/);
    expect(overrides('ANDROID', [v3, 'physics-2d-box2d-jsb'])[entry]).toBe(unsupported);
    expect(overrides('HTML5', [v3])[entry]).toBeUndefined();
});

test.each(['box2d-v3-support', 'components/colliders/capsule-collider-2d', 'components/joints/joint-2d-base'])(
    'only Web builds that select v3 and development modes retain %s',
    (moduleName) => {
        const path = resolve(engine, 'cocos/physics-2d/framework', moduleName);
        const source = `${path}.ts`;
        const disabled = `${path}-disabled.ts`;
        const v2 = 'physics-2d-box2d';
        expect(overrides('HTML5', [v2])[source]).toBe(disabled);
        expect(overrides('WECHAT', [v2, v3])[source]).toBe(disabled);
        expect(overrides('WECHAT', ['physics-2d-box2d-wasm'])[source]).toBe(disabled);
        expect(overrides('ANDROID', ['physics-2d-box2d-jsb'])[source]).toBe(disabled);
        expect(overrides('HTML5', [v3])[source]).toBeUndefined();
        expect(overrides('HTML5', [v2, v3])[source]).toBeUndefined();
        expect(overrides('HTML5', [v2], 'PREVIEW')[source]).toBeUndefined();
        expect(overrides('HTML5', [v2], 'EDITOR')[source]).toBeUndefined();
    },
);

test.each(['physics-2d-builtin', 'physics-2d-box2d', 'physics-2d-box2d-wasm'])(
    'WeChat can strip v3 when %s is selected',
    (backend) => {
        expect(overrides('WECHAT', [backend, v3])[entry]).toBe(unsupported);
        expect(() => overrides('WECHAT', [backend])).not.toThrow();
    },
);
