const { copyFileSync, mkdirSync, statSync } = require('node:fs');
const { join, resolve } = require('node:path');

const extensionName = 'neural-probe-model';
const source = join(__dirname, '..', 'editor', 'extensions', extensionName);

function main (appDir) {
    const extensions = resolve(appDir, 'modules', 'engine-extensions', 'extensions');
    const info = statSync(extensions, { throwIfNoEntry: false });
    if (!info || !info.isDirectory()) {
        throw new Error('Expected the unpacked Creator app staging directory containing modules/engine-extensions/extensions.');
    }

    const destination = join(extensions, extensionName);
    mkdirSync(destination, { recursive: true });
    for (const file of ['package.json', 'server.js', 'scene.js', 'validation.js', 'model-schema.json', 'model-layout.js',
        'model-binary.js', 'model-float-storage.js', 'probe-asset-folder.js', 'builder.js', 'build-hooks.js', 'build-preflight.js']) {
        copyFileSync(join(source, file), join(destination, file));
    }
    console.log(`Staged ${extensionName} in ${destination}`);
}

try {
    if (process.argv.length !== 3) {
        throw new Error('Usage: node scripts/stage-creator-neural-probe-extension.cjs <creator-app-staging-directory>');
    }
    main(process.argv[2]);
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
