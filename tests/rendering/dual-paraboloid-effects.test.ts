import fs from 'fs';
import path from 'path';
import os from 'os';

jest.mock('cc/editor/offline-mappings', () => require('../../editor/exports/offline-mappings'), { virtual: true });

// The Effect compiler is located in the editor repository; it is explicitly selected via an environment variable to avoid being tied to the developer's installation path.
const compilerPath = process.env.COCOS_EFFECT_COMPILER;
const testEffect = compilerPath ? test : test.skip;

testEffect.each(['builtin-standard', 'builtin-toon', 'builtin-terrain', 'legacy/standard', 'legacy/toon', 'legacy/terrain'])(
    'Double Parabolic Shadow Compatible Material Compilation: %s', (name) => {
        const compiler = require(compilerPath!);
        const root = path.resolve(__dirname, '../..');
        compiler.options.throwOnError = true;
        compiler.options.throwOnWarning = false;
        // Jest does not have a WebGL context; the compilation of Effects is verified here, while GPU compilation is verified using actual WebGL2.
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
        const caster = effect.shaders.find((shader) => shader.glsl3.vert.includes('CCGetOmniLightShadowPosition'));
        expect(caster).toBeDefined();
        expect(caster.glsl3.frag).toContain('gl_FragDepth');
        expect(caster.glsl1.frag).not.toContain('gl_FragDepth');
        if (name === 'builtin-standard') {
            const receiver = effect.shaders.find(shader => shader.glsl3.frag.includes('CCOmniLightShadowFactor'));
            const globals = receiver.builtins.globals.samplerTextures.map(sampler => sampler.name);
            expect(globals.filter(name => name.endsWith('ShadowMap'))).toEqual(['cc_punctualLightShadowMap']);
            const shadowBlock = receiver.descriptors.flatMap(set => set.blocks).find(block => block.name === 'CCShadow');
            expect(shadowBlock.members.map(member => member.name)).toContain('cc_shadowLPNLInfo');
        }
        if (process.env.COCOS_SHADOW_TEST_OUTPUT) {
            fs.writeFileSync(path.join(os.tmpdir(), `dpsm-${name.replace(/\//g, '-')}.json`), JSON.stringify(effect));
        }
    },
);
