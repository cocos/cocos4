import { createRequire } from 'module';
import { runInNewContext } from 'vm';
import type { transformFileSync } from '@babel/core';
import type { b2AABB, b2BroadPhase } from '@cocos/box2d/src/box2d';

test('Box2D v2 reports overlapping proxies after ccbuild lowers block-scoped loops', () => {
    // Resolve the same Babel core and transform as the Rollup plugin used by ccbuild.
    // The untransformed library in the other tests never exercises this loop rewrite.
    const build = createRequire(require.resolve('@cocos/ccbuild'));
    const babel = createRequire(build.resolve('@rollup/plugin-babel'))('@babel/core') as { transformFileSync: typeof transformFileSync };
    const env = createRequire(build.resolve('@babel/preset-env'));
    const result = babel.transformFileSync(require.resolve('@cocos/box2d/build/box2d/box2d.umd.js'), {
        babelrc: false,
        configFile: false,
        plugins: [env.resolve('@babel/plugin-transform-block-scoping')],
        compact: true,
        comments: false,
    });
    const box2d = {} as { b2AABB: typeof b2AABB; b2BroadPhase: typeof b2BroadPhase };
    runInNewContext(result!.code!, { module: {}, exports: box2d });
    const bounds = new box2d.b2AABB();
    bounds.lowerBound.Set(-1, -1);
    bounds.upperBound.Set(1, 1);
    const phase = new box2d.b2BroadPhase<number>();
    phase.CreateProxy(bounds, 1);
    phase.CreateProxy(bounds, 2);
    const pairs: number[][] = [];
    phase.UpdatePairs((a, b) => pairs.push([a, b].sort()));
    expect(pairs).toEqual([[1, 2]]);
});
