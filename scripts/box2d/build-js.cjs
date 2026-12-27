// Binaryen emits a standalone instantiate(imports) function. Keep its export
// names and the f32 rounding operations shared with the Wasm build.
const fs = require('node:fs');
const { minify } = require('terser');

async function main () {
    const [, , input, output] = process.argv;
    const source = fs.readFileSync(input, 'utf8');
    const result = await minify(`export default ${source}`, { module: true, ecma: 2015 });
    fs.writeFileSync(output, `${result.code}\n`);
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
