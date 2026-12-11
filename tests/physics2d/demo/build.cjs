const fs = require('node:fs/promises');
const path = require('node:path');
const { buildEngine } = require('@cocos/ccbuild');

const engine = path.resolve(__dirname, '../../..');
const output = path.resolve(process.argv[2] || path.join(engine, 'bin/physics2d-demo'));

async function build () {
    await fs.mkdir(output, { recursive: true });
    for (const [mode, backend] of [['v2', 'physics-2d-box2d-wasm'], ['v3', 'physics-2d-box2d-v3'], ['builtin', 'physics-2d-builtin']]) {
        await buildEngine({
            engine,
            out: path.join(output, mode),
            mode: 'BUILD',
            platform: 'HTML5',
            moduleFormat: 'esm',
            features: ['base', '2d', 'gfx-empty', 'legacy-pipeline', backend, ...(mode === 'v3' ? ['worker', 'worker-pool'] : [])],
            nativeCodeBundleMode: 'wasm',
            mangleProperties: false,
        });
    }
    await Promise.all([
        'index.html', 'demo.mjs', 'scenarios.mjs', 'cargo-course.mjs', 'probe-course.mjs', 'geometry-lab.mjs',
        'compare.html', 'compare.mjs', 'trajectory.mjs', 'trajectory-worker.mjs', 'style.css',
    ]
        .map((file) => fs.copyFile(path.join(__dirname, file), path.join(output, file))));
    await fs.copyFile(path.join(engine, 'native/external/emscripten/box2d-v3/box2d-v3.wasm'), path.join(output, 'trajectory.wasm'));
    console.log(`2D physics demo: ${output}`);
}

build().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
