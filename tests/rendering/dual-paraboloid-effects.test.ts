import fs from 'fs';
import path from 'path';
import os from 'os';

jest.mock('cc/editor/offline-mappings', () => require('../../editor/exports/offline-mappings'), { virtual: true });

// Effect 编译器位于编辑器仓库；通过环境变量显式选择，避免绑定开发者的安装路径。
const compilerPath = process.env.COCOS_EFFECT_COMPILER;
const testEffect = compilerPath ? test : test.skip;

testEffect.each(['builtin-standard', 'builtin-toon', 'builtin-terrain', 'legacy/standard', 'legacy/toon', 'legacy/terrain'])(
    '双抛物面兼容材质编译：%s', (name) => {
        const compiler = require(compilerPath!);
        const root = path.resolve(__dirname, '../..');
        compiler.options.throwOnError = true;
        compiler.options.throwOnWarning = false;
        // Jest 无 WebGL 上下文；这里验证 Effect 编译，GPU 编译由真实 WebGL2 验证。
        compiler.options.skipParserTest = true;
        compiler.options.chunkSearchFn = (names: string[]) => {
            for (const chunkName of names) {
                const file = path.join(root, 'editor/assets/chunks', `${chunkName}.chunk`);
                if (fs.existsSync(file)) return { name: chunkName, content: fs.readFileSync(file, 'utf8') };
            }
            return {};
        };
        const effect = compiler.buildEffect(name, fs.readFileSync(path.join(root, 'editor/assets/effects', `${name}.effect`), 'utf8'));
        expect(effect.shaders.length).toBeGreaterThan(0);
        const caster = effect.shaders.find((shader) => shader.glsl3.vert.includes('CCGetPointShadowPosition'));
        expect(caster).toBeDefined();
        expect(caster.glsl3.frag).toContain('gl_FragDepth');
        expect(caster.glsl1.frag).not.toContain('gl_FragDepth');
        if (process.env.COCOS_SHADOW_TEST_OUTPUT) {
            fs.writeFileSync(path.join(os.tmpdir(), `dpsm-${name.replace(/\//g, '-')}.json`), JSON.stringify(effect));
        }
    },
);
