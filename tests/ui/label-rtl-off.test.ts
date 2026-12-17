import { offAndOn } from './rtl-feature-switch';
import { HorizontalTextAlignment, Overflow, TextDirection } from '../../cocos/2d/components';
import { BitmapFont } from '../../cocos/2d/assets/bitmap-font';
import { fragmentText } from '../../cocos/2d/utils/text-utils';
import type { BitmapGlyph, BitmapLayout } from './bmfont-layout-harness';
import {
    BITMAP_LAYOUT_OVERFLOWS, BITMAP_LAYOUT_TEXTS, layoutBitmap, makeBitmapFont,
} from './bmfont-layout-harness';
import {
    CHAR_LAYOUT_OVERFLOWS, CHAR_LAYOUT_TEXTS, CharLayout, installCharLayoutEnv, layoutChar, measureText,
} from './char-layout-harness';

// A build in which the rtl-text feature is left out lays its labels out with the `text-*-empty.ts` files in the place
// of the modules of the feature (`cc.config.json`). Here the engine is switched over to them while it runs
// (`rtl-feature-switch.ts`), and what comes of a text that needs nothing of the feature is compared with what comes
// of it while the feature is on: it has to be the same, to the letter and to the pixel. The texts are those of the
// layout tests that read left to right. The files themselves are put to the proof in `text-rtl-empty.test.ts`.

// Whether the letters drawn in a layout are placed from the left to the right, in the order they are read in
function fromLeftToRight (layout: { letters: { valid: boolean; x: number; line: number }[] }): boolean {
    const drawn = layout.letters.filter((letter) => letter.valid);

    return drawn.every((letter, index) => index === 0
        || letter.line !== drawn[index - 1].line || letter.x >= drawn[index - 1].x);
}

// Each letter of a layout with the tile it is drawn with, in the order the text is read in
function lettersAndTilesOf (layout: { letters: { char: string; tile: string }[] }): string[][] {
    return layout.letters.map((letter) => [letter.char, letter.tile]);
}

const WIDTHS = [40, 240];
const ALIGNMENTS = [HorizontalTextAlignment.LEFT, HorizontalTextAlignment.CENTER, HorizontalTextAlignment.RIGHT];
const SPACINGS = [0, 2];

// The texts of the layout tests that read left to right, and two that read right to left
const TEXTS = [...new Set([...CHAR_LAYOUT_TEXTS, ...BITMAP_LAYOUT_TEXTS].map(([, text]) => text))];
const RIGHT_TO_LEFT = ['مرحبا Hello', 'مرحبا (1) Hello'];

// A font with a tile for every character of the texts: how much a letter takes from the pen and where its ink is,
// made up from its character, different for each, as in `label-bmfont-regression.test.ts`
function fontFor (texts: string[]): BitmapFont {
    const glyphs: Record<number, BitmapGlyph> = {};
    for (const text of texts) {
        for (const character of text) {
            const code = character.codePointAt(0)!;
            if (glyphs[code]) {
                continue;
            }
            const width = character === ' ' ? 10 : 6 + (code % 7);
            glyphs[code] = {
                advance: character === ' ' ? 10 : width + (code % 3) - 1,
                box: [-1 + (code % 2), -2 - (code % 4), -1 + (code % 2) + width, 24 + (code % 5)],
            };
        }
    }
    const kerning: Record<number, number> = {};
    for (const [first, second, amount] of [['A', 'V', -4], ['T', 'o', -3], ['中', '文', 1]] as const) {
        kerning[(first.codePointAt(0)! << 16) | second.codePointAt(0)!] = amount;
    }

    return makeBitmapFont(glyphs, kerning, 40, 30);
}

// The layouts of a text in cache mode CHAR, in the ways a label can be laid out in
function charLayouts (text: string): CharLayout[] {
    const out: CharLayout[] = [];
    for (const [overflow, wrap] of CHAR_LAYOUT_OVERFLOWS) {
        for (const align of ALIGNMENTS) {
            for (const spacingX of SPACINGS) {
                for (const width of WIDTHS) {
                    out.push(layoutChar(text, { overflow, wrap, align, spacingX, width, height: 60 }));
                }
            }
        }
    }

    return out;
}

// The layouts of a text in a bitmap font, in the ways a label can be laid out in
function bitmapLayouts (font: BitmapFont, text: string): BitmapLayout[] {
    const out: BitmapLayout[] = [];
    for (const [overflow, wrap] of BITMAP_LAYOUT_OVERFLOWS) {
        for (const align of ALIGNMENTS) {
            for (const spacingX of SPACINGS) {
                for (const width of WIDTHS) {
                    out.push(layoutBitmap(text, { font, overflow, wrap, align, spacingX, width, height: 70 }));
                }
            }
        }
    }

    return out;
}

// Where the lines of a text break, at the widths a label has
function linesOf (text: string): string[][] {
    return [20, 37, 60, 120, 240, 1000].map((width) => fragmentText(text, measureText(text), width, measureText));
}

// What comes of a text in a bitmap font with the feature off and with it on, as [off, on]
function bitmapOffAndOn (text: string): [BitmapLayout[], BitmapLayout[]] {
    return offAndOn(() => bitmapLayouts(fontFor([text]), text));
}

describe('a build in which the rtl-text feature is left out', () => {
    beforeAll(installCharLayoutEnv);

    // each text on its own: a failure names the text
    for (const [name, text] of CHAR_LAYOUT_TEXTS) {
        test(`lay out "${name}" in cache mode CHAR as the feature does`, () => {
            const [off, on] = offAndOn(() => charLayouts(text));
            expect(off).toEqual(on);
        });
    }

    describe('in a bitmap font', () => {
        for (const [name, text] of BITMAP_LAYOUT_TEXTS) {
            test(`lay out "${name}" as the feature does`, () => {
                const [off, on] = bitmapOffAndOn(text);
                expect(off).toEqual(on);
            });
        }
    });

    test('break the lines of a text where the feature does', () => {
        const [off, on] = offAndOn(() => TEXTS.map(linesOf));
        expect(off).toEqual(on);
    });

    test.each([
        ['hello «café»', ['hello «', 'café»']],
        ['hello （abc）', ['hello （', 'abc）']],
        ['hello ⟦abc⟧', ['hello ⟦', 'abc⟧']],
        ['hello «Đỗ»', ['hello «Đỗ', '»']],
        ['hello «Ёж»', ['hello «Ёж', '»']],
    ] as [string, string[]][])(
        'keep the legacy word boundaries and paired punctuation in "%s"',
        (text, lines) => {
            const [off, on] = offAndOn(() => fragmentText(text, measureText(text), 75, measureText));
            // the space the first line of a text that reads left to right ends with is still there
            expect(off).toEqual(lines);
            expect(off).toEqual(on);
        },
    );

    test('keep supplementary characters intact next to legacy words', () => {
        const text = 'abc😀xyz';
        const [off, on] = offAndOn(() => linesOf(text));
        for (const lines of [...off, ...on]) {
            expect(lines.join('')).toBe(text);
            expect(lines.some((line) => line.includes('😀'))).toBe(true);
        }
    });

    // What a text of a script that reads right to left comes to without the feature: not as it is read, but as the
    // engine laid it out before there was a feature. The feature is not supported then; this is what is seen in its
    // place: every letter on its own, in the order of the text, from the left.
    test('lay a text that reads right to left out from left to right, letter by letter', () => {
        const [text] = RIGHT_TO_LEFT;
        const [off] = offAndOn(() => [charLayouts(text), bitmapLayouts(fontFor(RIGHT_TO_LEFT), text)]);
        for (const layout of [...off[0], ...off[1]]) {
            expect(layout.lineIsRtl).toEqual(layout.parsedString.map(() => false));
            expect(fromLeftToRight(layout)).toBe(true);
        }
        expect(off[0][0].parsedString).toEqual([text]);
        expect(lettersAndTilesOf(off[0][0])).toEqual(Array.from(text, (letter) => [letter, letter]));
        expect(lettersAndTilesOf(off[1][0])).toEqual(Array.from(text, (letter) => [letter, letter]));
    });

    test('lay a label that is told to read right to left out in the order of its text all the same', () => {
        const [, text] = RIGHT_TO_LEFT;
        const [off] = offAndOn(() => [
            layoutChar(text, { overflow: Overflow.CLAMP, direction: TextDirection.RTL }),
            layoutBitmap(text, { font: fontFor([text]), overflow: Overflow.CLAMP, direction: TextDirection.RTL }),
        ]);
        for (const layout of off) {
            expect(fromLeftToRight(layout)).toBe(true);
            expect(lettersAndTilesOf(layout)).toEqual(Array.from(text, (letter) => [letter, letter]));
        }
    });
});
