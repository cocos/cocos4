import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { UITransform } from '../../cocos/2d';
import { HorizontalTextAlignment, Label, Overflow, VerticalTextAlignment } from '../../cocos/2d/components';
import { BitmapFont } from '../../cocos/2d/assets/bitmap-font';
import { SpriteFrame } from '../../cocos/2d/assets/sprite-frame';
import { LetterRenderTexture } from '../../cocos/2d/assembler/label/font-utils';
import { TextProcessing } from '../../cocos/2d/assembler/label/text-processing';
import { getSymbolLength } from '../../cocos/2d/utils/text-utils';
import { Node } from '../../exports/base';
import { installCharLayoutEnv, round } from './char-layout-harness';
import { layoutBitmap, makeBitmapFont } from './bmfont-layout-harness';

// The layout of a label in a bitmap font where no letter of the Arabic block is: it is what it was before a
// bitmap font gave the letters of the Arabic block their forms, cut words at the end of a line, and looked the
// kerning up from the tiles drawn. The layouts were written down by the engine before that (the fixture), and are
// compared with the layouts of the engine now. To write the fixture down again:
//     BMFONT_REGRESSION_OUT=<file> jest tests/ui/label-bmfont-regression.test.ts

// The characters of the font: the printable ones of ASCII, a few of the CJK scripts, and an emoji
const CHARACTERS = `${Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i)).join('')}中文测试，标点。\u{1F600}`;

// How much a letter takes from the pen and where its ink is, from its character: made up, different for each,
// with an ink that hangs over its advance for some
function glyphOf (character: string): { advance: number; box: [number, number, number, number] } {
    const code = character.codePointAt(0)!;
    const width = character === ' ' ? 10 : 6 + (code % 7);
    const advance = character === ' ' ? 10 : width + (code % 3) - 1;

    return { advance, box: [-1 + (code % 2), -2 - (code % 4), -1 + (code % 2) + width, 24 + (code % 5)] };
}

// The kerning of the pairs of the font
const PAIRS = [['A', 'V', -4], ['T', 'o', -3], ['a', 'v', -2], ['中', '文', 1]] as const;

// A font with a tile for each character of `characters`, and the kerning of `pairs`
function makeFont (characters = CHARACTERS, pairs: readonly (readonly [string, string, number])[] = PAIRS): BitmapFont {
    const texture = new LetterRenderTexture();
    texture.initWithSize(512, 512);
    const spriteFrame = new SpriteFrame();
    spriteFrame.texture = texture;
    const fontDefDictionary: Record<number, { rect: { x: number; y: number; width: number; height: number }; xOffset: number; yOffset: number; xAdvance: number }> = {};
    for (const character of new Set(Array.from(characters))) {
        const { advance, box } = glyphOf(character);
        fontDefDictionary[character.codePointAt(0)!] = {
            rect: { x: 0, y: 0, width: Math.ceil(box[2] - box[0]), height: Math.ceil(box[3] - box[1]) },
            xOffset: box[0], yOffset: 30 - box[3], xAdvance: advance,
        };
    }

    const kerning: Record<number, number> = {};
    for (const [first, second, amount] of pairs) {
        kerning[(first.codePointAt(0)! << 16) | second.codePointAt(0)!] = amount;
    }

    const font = new BitmapFont();
    font.spriteFrame = spriteFrame;
    font.fontSize = 20;
    font.fntConfig = { fontSize: 20, commonHeight: 30, atlasName: 'regression', fontDefDictionary, kerningDict: kerning };
    font.onLoaded();

    return font;
}

// The texts: none has a letter of the Arabic block
const TEXTS = [
    '', '\n', ' ', 'Hello, World!', 'AVATAR Toy', 'AVATAR WAFTING? "quoted" (yes) [no] <tag> {x}',
    'The quick brown fox jumps over the lazy dog', '12345 67.89%, +12 -3 (1) [2] {3}', 'a\r\nb\nc', '\n\nHello\n\nWorld\n\n',
    '  leading and trailing  ', '中文测试，标点。', '中文English混排123', 'AVATAR中文Toy', 'x'.repeat(80),
    'antidisestablishmentarianism supercalifragilisticexpialidocious', 'a\tb\tc', 'ab\u{1F600}cd', 'ab\u0301cd', '!?', 'a',
];
// the texts laid out in every way the label can be; the others in the ways that tell the ways apart
const EVERY_WAY = ['AVATAR Toy', 'The quick brown fox jumps over the lazy dog', 'a\r\nb\nc', '  leading and trailing  ', '中文English混排123'];

interface Case {
    text: string;
    overflow: Overflow;
    wrap: boolean;
    width: number;
    height: number;
    align: HorizontalTextAlignment;
    fontSize: number;
    lineHeight: number;
    spacingX: number;
}

function cases (): Case[] {
    const out: Case[] = [];
    for (const text of TEXTS) {
        const overflows = [Overflow.NONE, Overflow.CLAMP, Overflow.RESIZE_HEIGHT, Overflow.SHRINK];
        const widths = EVERY_WAY.includes(text) ? [60, 240] : [60];
        const aligns = EVERY_WAY.includes(text)
            ? [HorizontalTextAlignment.LEFT, HorizontalTextAlignment.CENTER, HorizontalTextAlignment.RIGHT]
            : [HorizontalTextAlignment.LEFT];
        for (const overflow of overflows) {
            for (const wrap of [true, false]) {
                for (const width of widths) {
                    for (const align of aligns) {
                        out.push({ text, overflow, wrap, width, height: 70, align, fontSize: 20, lineHeight: 30, spacingX: 0 });
                    }
                }
            }
        }
    }
    // the same text at other sizes
    for (const [fontSize, lineHeight, spacingX] of [[12, 14, 0], [30, 40, 0], [20, 24, 3]] as const) {
        for (const overflow of [Overflow.CLAMP, Overflow.SHRINK]) {
            out.push({ text: 'AVATAR Toy 中中文\nThe quick brown fox', overflow, wrap: true, width: 120, height: 70, align: HorizontalTextAlignment.LEFT, fontSize, lineHeight, spacingX });
        }
    }

    return out;
}

// What the layout of a label comes to
interface Layout {
    box: number[];
    fontSize: number;
    lines: string[];
    linesWidth: number[];
    linesOffsetX: number[];
    lineIsRtl: boolean[];
    // char, valid, x, y, line: a letter each
    letters: (string | number | boolean)[][];
    vertices: number;
}

function layoutOf (font: BitmapFont, { text, overflow, wrap, width, height, align, fontSize, lineHeight, spacingX }: Case): Layout {
    const node = new Node('label');
    const transform = node.addComponent(UITransform);
    const label = node.addComponent(Label);
    label.string = '';
    label.font = font;
    label.overflow = overflow;
    label.enableWrapText = wrap;
    label.horizontalAlign = align;
    label.verticalAlign = VerticalTextAlignment.TOP;
    label.fontSize = fontSize;
    label.lineHeight = lineHeight;
    label.spacingX = spacingX;
    label.string = text;
    transform.setContentSize(width, height);
    label.updateRenderData(true);

    const lettersInfo = (TextProcessing.instance as any)._lettersInfo as { char: string; valid: boolean; x: number; y: number; line: number }[];
    const letters: (string | number | boolean)[][] = [];
    for (let i = 0; i < getSymbolLength(text); i++) {
        const info = lettersInfo[i];
        if (info) {
            letters.push([info.char, info.valid, round(info.x), round(info.y), info.line]);
        }
    }

    return {
        box: [round(transform.width), round(transform.height)],
        fontSize: label.actualFontSize,
        lines: label.textLayoutData.parsedString.slice(),
        linesWidth: label.textLayout.linesWidth.map(round),
        linesOffsetX: label.textLayout.linesOffsetX.map(round),
        lineIsRtl: label.textLayoutData.lineIsRtl.slice(),
        letters,
        vertices: label.renderData ? label.renderData.vertexCount : 0,
    };
}

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'arabic-layout', 'bmfont-layout-before.json');

// whether a case lays its label out in SHRINK at a size other than the size of the font
const shrinksAtAnotherSize = (item: Case): boolean => item.overflow === Overflow.SHRINK && item.fontSize !== 20;

test('the layout of a label in a bitmap font is what it was before the letters of the Arabic block were given their forms', () => {
    installCharLayoutEnv();
    const font = makeFont();
    const out: Record<string, Layout> = {};
    for (const item of cases()) {
        out[JSON.stringify(item)] = layoutOf(font, item);
    }

    if (process.env.BMFONT_REGRESSION_OUT) {
        fs.writeFileSync(process.env.BMFONT_REGRESSION_OUT, JSON.stringify(out));
        console.log(`${process.env.BMFONT_REGRESSION_OUT}: ${Object.keys(out).length} layouts`);

        return;
    }

    const before: Record<string, Layout> = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
    expect(Object.keys(out)).toEqual(Object.keys(before));
    for (const key of Object.keys(out)) {
        // the layout of a label in SHRINK at a size other than the size of its font is not what it was: its lines
        // take a line height as far as the size of the label was shrunk now, where they took less (see "the lines of
        // a label in a bitmap font that shrinks" below)
        const options: Case = JSON.parse(key);
        if (shrinksAtAnotherSize(options)) {
            continue;
        }
        // CLAMP now emits every partially visible quad and drops fully hidden tiles.
        // Derive the expected count from the original positions and the test font's ink boxes.
        // Scaled and non-default line-height cases retain their original vertex counts.
        if (options.overflow === Overflow.CLAMP && options.lineHeight === 30) {
            const original = before[key];
            original.vertices = 4 * original.letters.filter(([character, valid, x, y, line]) => {
                const left = Number(x) + original.linesOffsetX[Number(line)];
                const box = glyphOf(String(character)).box;
                return valid && options.height + Number(y) > 0 && left < options.width && left + box[2] - box[0] > 0;
            }).length;
        }
        // the same layout to the pixel, and the same to a tenth of the way the letters are placed
        expect({ case: key, layout: out[key] }).toEqual({ case: key, layout: before[key] });
    }
    // the layouts that are not what they were are those, two of the labels at another size, and no others
    const changed = Object.keys(out).filter((key) => JSON.stringify(out[key]) !== JSON.stringify(before[key]));
    const leftOut = Object.keys(out).filter((key) => shrinksAtAnotherSize(JSON.parse(key)));
    expect(leftOut.length).toBe(2);
    expect(changed.sort()).toEqual(leftOut.sort());
});

// One line of text in the font, laid out as the node asks
function oneLine (font: BitmapFont, text: string, overflow = Overflow.NONE): Layout {
    return layoutOf(font, { text, overflow, wrap: false, width: 60, height: 70, align: HorizontalTextAlignment.LEFT, fontSize: 20, lineHeight: 30, spacingX: 0 });
}

// Where the pen is when each letter of a layout is drawn, in the order they are read in
function pensOf (layout: Layout): number[] {
    const scale = layout.fontSize / 20;

    return layout.letters.filter(([, valid]) => valid).map(([char, , x]) => (x as number) - glyphOf(char as string).box[0] * scale);
}

// The kerning of a bitmap font is looked up from the tiles that are drawn, between the ones next to each other
// on a line. Before it was looked up from the characters of the text, and the last pair of a text was left out.
describe('the kerning of a bitmap font', () => {
    const font: BitmapFont = makeFont();

    test('is given between two letters next to each other, the last pair of a text among them', () => {
        installCharLayoutEnv();
        // the pen after the letter before, less the kerning of the pair
        expect(pensOf(oneLine(font, 'AV'))[1]).toBe(glyphOf('A').advance - 4);
        expect(pensOf(oneLine(font, 'To'))[1]).toBe(glyphOf('T').advance - 3);
        expect(pensOf(oneLine(font, '中文'))[1]).toBe(glyphOf('中').advance + 1);
        // a pair the font has no kerning for
        expect(pensOf(oneLine(font, 'AT'))[1]).toBe(glyphOf('A').advance);
        expect(pensOf(oneLine(font, 'A中V'))[2]).toBe(glyphOf('A').advance + glyphOf('中').advance);
    });

    test('is not carried over the end of a line', () => {
        installCharLayoutEnv();
        const lines = oneLine(font, 'A\nV');
        expect(lines.lines).toEqual(['A', 'V']);
        expect(pensOf(lines)).toEqual([0, 0]);
    });

    test('is given for the letters around a letter the font has no tile for', () => {
        installCharLayoutEnv();
        const layout = oneLine(font, 'A\u{2F800}V');
        // the letter that is not drawn takes no part
        expect(layout.letters.map(([char, valid]) => [char, valid])).toEqual([['A', true], ['\u{2F800}', false], ['V', true]]);
        expect(pensOf(layout)[1]).toBe(glyphOf('A').advance - 4);
    });

    // A line that reads right to left places its tiles in the order they are read in from the right, and a run that
    // reads left to right inside it the other way: the kerning is between two letters next to each other on the
    // line all the same. It used to be given to the pen as the letters were read, which a line that is ordered
    // from the advances of its letters leaves out.
    test('is given in a line that reads right to left, and in a run that reads left to right inside it', () => {
        installCharLayoutEnv();
        const BEH_INITIAL = '\u{FE91}'; const TEH_FINAL = '\u{FE96}';
        const arabic = makeFont(`${CHARACTERS}${BEH_INITIAL}${TEH_FINAL}`, [...PAIRS, [BEH_INITIAL, TEH_FINAL, -3] as const]);
        // a word of a beh and a teh: the beh is drawn next to the teh, which ends the word on the left. The letters
        // are told apart by the tiles they are drawn with, not by their text
        const word = oneLine(arabic, '\u{628}\u{62A}');
        expect(word.lineIsRtl).toEqual([true]);
        expect(word.letters.map(([char, valid]) => [char, valid])).toEqual([['\u{628}', true], ['\u{62A}', true]]);
        const [behX, tehX] = word.letters.map(([, , x]) => x as number);
        expect((behX - glyphOf(BEH_INITIAL).box[0]) - (tehX - glyphOf(TEH_FINAL).box[0])).toBe(glyphOf(TEH_FINAL).advance - 3);
        // a letter that reads right to left with a Latin pair after it: "AV" is drawn on the left of it, from A to V
        const mixed = oneLine(arabic, `${BEH_INITIAL}AV`);
        expect(mixed.lineIsRtl).toEqual([true]);
        expect(mixed.letters.map(([char, valid]) => [char, valid])).toEqual([[BEH_INITIAL, true], ['A', true], ['V', true]]);
        expect(pensOf(mixed)[2] - pensOf(mixed)[1]).toBe(glyphOf('A').advance - 4);
        // a text that reads left to right lays the word of the Arabic letters out from its own end, with its kerning
        const leftToRight = layoutOf(arabic, { text: `AV ${BEH_INITIAL}${TEH_FINAL}`, overflow: Overflow.NONE, wrap: false, width: 60, height: 70, align: HorizontalTextAlignment.LEFT, fontSize: 20, lineHeight: 30, spacingX: 0 });
        expect(leftToRight.lineIsRtl).toEqual([false]);
        // from the left: A, V, a space, then the word from its end: the beh is a kerning nearer to the teh than its advance
        expect(pensOf(leftToRight)[3] - pensOf(leftToRight)[4]).toBe(glyphOf(TEH_FINAL).advance - 3);
    });
});

// The kerning of the pairs of the font changes whether a letter fits at the end of a line: the width a token is
// measured to have includes it, as the placement of its letters does.
describe('the kerning of a bitmap font at the end of a line', () => {
    const GLYPHS = {
        0x41: { advance: 10, box: [0, 0, 10, 10] as [number, number, number, number] },
        0x56: { advance: 10, box: [0, 0, 10, 10] as [number, number, number, number] },
        0x58: { advance: 10, box: [0, 0, 10, 10] as [number, number, number, number] },
    };
    const KERNING = (0x41 << 16) | 0x56;

    test('a negative kerning lets the pair fit on the line', () => {
        installCharLayoutEnv();
        const font = makeBitmapFont(GLYPHS, { [KERNING]: -2 });
        // "AV" is 10 + 10 - 2 = 18 wide, which fits the node
        const layout = layoutBitmap('AVX', { font, overflow: Overflow.CLAMP, wrap: true, width: 18, height: 100 });

        expect(layout.parsedString).toEqual(['AV', 'X']);
        expect(layout.linesWidth).toEqual([18, 10]);
    });

    test('a positive kerning sends the letter that no longer fits to the next line', () => {
        installCharLayoutEnv();
        const font = makeBitmapFont(GLYPHS, { [KERNING]: 2 });
        // "AV" is 10 + 10 + 2 = 22 wide, wider than the node
        const layout = layoutBitmap('AV', { font, overflow: Overflow.CLAMP, wrap: true, width: 20, height: 100 });

        expect(layout.parsedString).toEqual(['A', 'V']);
        expect(layout.linesWidth).toEqual([10, 10]);
    });
});

// The line each letter drawn in a layout is on and the top of that line: the letters are placed from the top,
// less what their tile hangs under it

function lineTops (layout: Layout): { line: number; top: number }[] {
    const scale = layout.fontSize / 20;

    return layout.letters.filter(([, valid]) => valid)
        .map(([char, , , y, line]) => ({ line: line as number, top: (y as number) + (30 - glyphOf(char as string).box[3]) * scale }));
}

// How far the top of each line of a layout is under the top of its first line
function linesUnder (layout: Layout): number[] {
    const tops = lineTops(layout);
    const first = tops[0].top;

    return tops.slice(1).filter((entry, i) => entry.line !== tops[i].line).map((entry) => first - entry.top);
}

// The lines of a label in SHRINK follow the size the letters were shrunk to: a line takes a line height as far as
// the size of the label was shrunk. A line used to take a line height as far as the size of the tiles of the font
// was shrunk to (the size of the label over the size of the font): a label shown at half the size of its font had
// its lines half a line height apart, and its text was never too tall for its node, so it never shrank.
describe('the lines of a label in a bitmap font that shrinks', () => {
    const font: BitmapFont = makeFont();
    const TEXT = 'The quick brown fox jumps';
    const layout = (fontSize: number, lineHeight: number, width: number, height: number) => layoutOf(font, {
        text: TEXT, overflow: Overflow.SHRINK, wrap: true, width, height, align: HorizontalTextAlignment.LEFT, fontSize, lineHeight, spacingX: 0,
    });
    // the labels are the same at the size of the font and at half of it: the one at half the size is the other one
    // at half the size, its node and its line height included
    const half = (fontSize: number, heightInLines: number) => layout(fontSize, fontSize * 3, fontSize * 6, fontSize * 3 * heightInLines);

    test('keeps its lines a line height apart in a label shown at half the size of its font', () => {
        installCharLayoutEnv();
        const small = half(10, 3);
        const full = half(20, 3);
        expect(small.fontSize).toBe(10);
        expect(small.lines.length).toBe(3);
        expect(full.lines).toEqual(small.lines);
        expect(linesUnder(small)).toEqual([30, 60]);
        expect(linesUnder(full)).toEqual([60, 120]);
    });

    test('shrinks a text that is too tall for its node, at half the size of its font as at its size', () => {
        installCharLayoutEnv();
        const small = half(10, 2);
        const full = half(20, 2);
        expect(small.lines.length).toBe(2);
        expect(small.fontSize).toBeLessThan(10);
        expect(full.lines).toEqual(small.lines);
        expect(full.fontSize!).toBeCloseTo(small.fontSize! * 2, 5);
        // the lines take a line height as far as the size was shrunk, and so fit in the node
        expect(linesUnder(small)).toEqual([30 * small.fontSize! / 10]);
        expect(linesUnder(full)).toEqual([60 * full.fontSize! / 20]);
        expect(small.box).toEqual([60, 60]);
    });
});
