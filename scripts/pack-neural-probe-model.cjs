'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validateModelStructure } = require('../editor/extensions/neural-probe-model/validation');
const { encodeProbeBinary, decodeProbeBinary } = require('../editor/extensions/neural-probe-model/model-binary');

function pack(input, output) {
    if (!input || !/\.json$/i.test(input) || (output && !/\.bin$/i.test(output)) || process.argv.length > 4) {
        throw new Error('Usage: node scripts/pack-neural-probe-model.cjs model.json [output.bin]');
    }
    const target = output || input.replace(/\.json$/i, '.bin');
    const original = fs.readFileSync(input);
    const data = JSON.parse(original.toString('utf8'));
    if (!validateModelStructure(data)) throw new Error('Invalid neural probe model JSON.');
    const bytes = encodeProbeBinary(data);
    if (!validateModelStructure(decodeProbeBinary(bytes), { binary: true })) {
        throw new Error('The converted probe asset failed validation.');
    }
    // Never replace an asset, its meta, or an existing scene reference.
    fs.writeFileSync(target, Buffer.from(bytes), { flag: 'wx' });
    console.log(`${path.resolve(target)} (${original.length} -> ${bytes.byteLength} bytes)`);
}

try {
    pack(process.argv[2], process.argv[3]);
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
