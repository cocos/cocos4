const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildEngine } = require('@cocos/ccbuild');

const engine = path.resolve(__dirname, '../../..');
const output = path.join(__dirname, '../dist/game-engine');

async function importFixture(file) {
    // The tracked fixture modules are JS-compatible, including on Node versions that do not import .ts.
    const source = await fs.readFile(path.join(engine, 'tests/fixtures', file));
    return import(`data:text/javascript;base64,${source.toString('base64')}`);
}

function adaptFixtureShader(source) {
    // The scene uses an unshadowed SphereLight. The old test effect's combined shadow
    // and CSM UBO predates the engine's current CCShadow layout and cannot be bound to it.
    return source
        .replace(/^#if CC_RECEIVE_SHADOW\s*$/gm, '#if 0')
        .replace(/^(?:highp mat4 cc_matLightPlaneProj;|highp (?:mat4|vec4) cc_(?:matCSM|csm)[^;]+;)[ \t]*\n/gm, '');
}

async function build() {
    const requiredExternal = path.join(engine, 'native/external/emscripten/webgpu/glslang.wasm');
    await fs.access(requiredExternal).catch(() => {
        throw new Error('Missing Cocos WebGPU toolchain. Run npm run update:native-external at the engine root.');
    });

    const scriptOptions = { cwd: engine, stdio: 'inherit' };
    try {
        await fs.access(path.join(engine, 'pal'));
    } catch {
        execFileSync(process.execPath, ['scripts/spread-pal.cjs'], scriptOptions);
    }
    require('../../../scripts/ensure-pal.cjs')();
    execFileSync(process.execPath, ['scripts/build-neural-probe-worker.cjs', '--check'], scriptOptions);
    execFileSync(process.execPath, ['scripts/build-debug-infos.js'], scriptOptions);
    execFileSync(process.execPath, ['scripts/build-const.js'], scriptOptions);
    await buildEngine({
        engine,
        out: output,
        mode: 'BUILD',
        platform: 'HTML5',
        moduleFormat: 'esm',
        targets: { chrome: '113', safari: '26', firefox: '141' },
        features: ['base', '3d', 'primitive', 'legacy-pipeline', 'gfx-webgpu', 'light-probe'],
        nativeCodeBundleMode: 'wasm',
        mangleProperties: false,
        flags: { WEBGPU: true },
    });

    // Start the compiled engine standalone with the same built-in effect data the engine's tests use.
    const [{ effects }, { glsl4 }, { adaptNeuralProbeEffect }, specularChunk] = await Promise.all([
        importFixture('builtin-effects.ts'),
        importFixture('builtin-glsl4.ts'),
        import('./specular.mjs'),
        fs.readFile(path.join(engine, 'editor/assets/chunks/builtin/functionalities/neural-probe-specular.chunk'), 'utf8'),
    ]);
    const builtins = effects.flatMap((effect, index) => {
        if (effect.name !== 'builtin-unlit' && effect.name !== 'builtin-standard') return [];
        const shaders = effect.shaders.map((shader, i) => {
            const sources = glsl4[index][i];
            return {
                ...shader,
                glsl4: { vert: adaptFixtureShader(sources.vert), frag: adaptFixtureShader(sources.frag) },
            };
        });
        const standaloneEffect = { ...effect, shaders };
        return [effect.name === 'builtin-standard' ? adaptNeuralProbeEffect(standaloneEffect, specularChunk) : standaloneEffect];
    });
    await fs.writeFile(path.join(output, 'builtins.json'), JSON.stringify(builtins));
    console.log(`Cocos3D WebGPU build ready at ${path.relative(engine, output)}`);
}

build().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
