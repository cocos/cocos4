import fs from 'fs';
import path from 'path';
import { fontOfOracle, installBitmapLayoutEnv, wrappedLayouts, wrappedStrings } from './bmfont-layout-harness';

// Writes the text of every line of the layouts the test of the lines of a wrapped text of a bitmap font examines,
// for the lines oracle to shape with a font of the system:
//     BMFONT_LINES_OUT=<directory> jest tests/ui/bmfont-lines-dump.test.ts
// writes <directory>/<font>-40-lines.json: the lines, each once.

const FONTS = ['arial-40.json', 'geeza-pro-40.json'];

const out = process.env.BMFONT_LINES_OUT;
const dump = out ? test : test.skip;

dump('writes the lines of the wrapped layouts', () => {
    installBitmapLayoutEnv();
    for (const name of FONTS) {
        const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'arabic-layout', name), 'utf8'));
        const font = fontOfOracle(fixture);
        const lines = new Set<string>();
        for (const { text } of wrappedStrings(fixture.strings)) {
            for (const layout of wrappedLayouts(text, font)) {
                for (const line of layout.parsedString) {
                    lines.add(line);
                }
            }
        }

        const file = path.join(out, name.replace('.json', '-lines.json'));
        fs.writeFileSync(file, JSON.stringify(Array.from(lines).sort()));
        console.log(`${file}: ${lines.size} lines`);
    }
});
