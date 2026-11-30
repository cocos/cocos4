const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildEngine } = require('@cocos/ccbuild');

const engine = path.resolve(__dirname, '../..');
const output = path.join(__dirname, 'dist', 'engine');

async function build() {
    const requiredExternal = path.join(engine, 'native/external/emscripten/webgpu/glslang.wasm');
    if (!fs.existsSync(requiredExternal)) {
        throw new Error('Missing Cocos WebGPU toolchain. Run npm run update:native-external at the engine root.');
    }

    const scriptOptions = { cwd: engine, stdio: 'inherit' };
    if (!fs.existsSync(path.join(engine, 'pal'))) {
        execFileSync(process.execPath, ['scripts/spread-pal.cjs'], scriptOptions);
    }
    require('../../scripts/ensure-pal.cjs')();
    execFileSync(process.execPath, ['scripts/build-debug-infos.js'], scriptOptions);
    execFileSync(process.execPath, ['scripts/build-const.js'], scriptOptions);
    await buildEngine({
        engine,
        out: output,
        mode: 'BUILD',
        platform: 'HTML5',
        moduleFormat: 'esm',
        features: ['base', 'gfx-webgpu'],
        nativeCodeBundleMode: 'wasm',
        mangleProperties: false,
        flags: { WEBGPU: true },
    });
    console.log(`Cocos WebGPU build ready at ${path.relative(engine, output)}`);
}

build().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
