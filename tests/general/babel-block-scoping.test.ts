import { createRequire } from 'module';
import { runInNewContext } from 'vm';
import type { transformSync } from '@babel/core';

test('Babel preserves captured values when a later binding reuses the loop variable name', () => {
    // Use the Babel core and block-scoping transform resolved by ccbuild's Rollup toolchain.
    const build = createRequire(require.resolve('@cocos/ccbuild'));
    const babel = createRequire(build.resolve('@rollup/plugin-babel'))('@babel/core') as { transformSync: typeof transformSync };
    const env = createRequire(build.resolve('@babel/preset-env'));

    // Capturing a local initialized from i makes Babel extract the loop body into a helper.
    // The helper and the loop must agree on the renamed counter when a later i is in scope.
    const source = `
        const readers = [];
        for (let i = 0; i < 2; ++i) {
            const value = i;
            readers.push(() => value);
        }
        let i = 10;
        [readers[0](), readers[1](), i];
    `;
    const result = babel.transformSync(source, {
        babelrc: false,
        configFile: false,
        plugins: [env.resolve('@babel/plugin-transform-block-scoping')],
    });
    expect(runInNewContext(result!.code!)).toEqual([0, 1, 10]);
});
