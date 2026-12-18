import fs from 'fs';
import path from 'path';
import { UITransform } from '../../cocos/2d';
import { HorizontalTextAlignment, Label, Overflow, TextDirection } from '../../cocos/2d/components';
import { BitmapFont, FontLetterDefinition } from '../../cocos/2d/assets/bitmap-font';
import { SpriteFrame } from '../../cocos/2d/assets/sprite-frame';
import { LetterRenderTexture } from '../../cocos/2d/assembler/label/font-utils';
import { TextProcessing } from '../../cocos/2d/assembler/label/text-processing';
import { getPresentationForm } from '../../cocos/2d/utils/text-characters';
import { getSymbolLength, isUnicodeSpace } from '../../cocos/2d/utils/text-utils';
import { Node } from '../../exports/base';
import { installCharLayoutEnv, round } from './char-layout-harness';

// The environment of the tests of the layout of text in a bitmap font: the font is made in the test, with the
// advance and the outline box of each of its glyphs, and there is no graphics device to upload its texture to.

export interface BitmapGlyph {
    // how far the pen moves for the glyph
    advance: number;
    // the outline of the glyph: left, bottom, right, top, from the pen
    box: [number, number, number, number];
}

let fonts = 0;

export function makeBitmapFont (
    glyphs: Record<number, BitmapGlyph>,
    kerning: Record<number, number> = {},
    fontSize = 40,
    ascent = 30,
): BitmapFont {
    const texture = new LetterRenderTexture();
    texture.initWithSize(512, 512);
    const spriteFrame = new SpriteFrame();
    spriteFrame.texture = texture;
    const fontDefDictionary: Record<number, { rect: { x: number; y: number; width: number; height: number }; xOffset: number; yOffset: number; xAdvance: number }> = {};
    for (const code of Object.keys(glyphs)) {
        const glyph = glyphs[+code];
        fontDefDictionary[+code] = {
            rect: { x: 0, y: 0, width: Math.ceil(glyph.box[2] - glyph.box[0]), height: Math.ceil(glyph.box[3] - glyph.box[1]) },
            xOffset: glyph.box[0],
            yOffset: ascent - glyph.box[3],
            xAdvance: glyph.advance,
        };
    }

    const font = new BitmapFont();
    font.spriteFrame = spriteFrame;
    font.fontSize = fontSize;
    font.fntConfig = { fontSize, atlasName: `layout-${fonts++}`, commonHeight: 48, fontDefDictionary, kerningDict: kerning };
    font.onLoaded();

    return font;
}

export function installBitmapLayoutEnv (): void {
    installCharLayoutEnv();
}

// The texts the layout of a label is examined with, as [name, text]
export const BITMAP_LAYOUT_TEXTS: [string, string][] = [
    ['empty', ''],
    ['newlines', '\n\n'],
    ['hello', 'Hello, World!'],
    ['sentence', 'The quick brown fox jumps over the lazy dog'],
    ['numbers', '12345 67.89%, +12 -3 (1) [2] {3}'],
    ['crlf', 'a\r\nb\nc'],
    ['spaces', '  leading and trailing  '],
    ['cjk', '中文测试，标点。'],
    ['mixed', '中文English混排123'],
    ['punctuation', 'AVATAR, WAFTING? "quoted" (yes) [no] <tag> {x}'],
    ['long-word', 'antidisestablishmentarianism supercalifragilisticexpialidocious'],
    ['tab', 'a\tb\tc'],
    ['single', 'a'],
    ['space', ' '],
    ['missing', 'ab\u{1F600}cd'],
];

export const BITMAP_LAYOUT_OVERFLOWS: [Overflow, boolean][] = [
    [Overflow.NONE, true], [Overflow.CLAMP, false], [Overflow.CLAMP, true],
    [Overflow.RESIZE_HEIGHT, true], [Overflow.SHRINK, true], [Overflow.SHRINK, false],
];

export interface BitmapLayoutOptions {
    font: BitmapFont;
    overflow?: Overflow;
    wrap?: boolean;
    align?: HorizontalTextAlignment;
    spacingX?: number;
    direction?: TextDirection;
    fontSize?: number;
    lineHeight?: number;
    // the size of the node
    width?: number;
    height?: number;
}

export interface BitmapLetter {
    // the text the letter stands for, in the order it is read in
    char: string;
    // the character of the tile drawn for the letter
    tile: string;
    valid: boolean;
    x: number;
    y: number;
    line: number;
}

export interface BitmapLayout {
    string: string;
    overflow: Overflow;
    wrap: boolean;
    align: HorizontalTextAlignment;
    spacingX: number;
    direction: TextDirection;
    box: [number, number];
    parsedString: string[];
    size: [number, number];
    fontSize: number;
    linesWidth: number[];
    lineIsRtl: boolean[];
    linesOffsetX: number[];
    // the vertices the text is drawn with: four a letter
    vertices: number;
    letters: BitmapLetter[];
}

export function layoutBitmap (string: string, options: BitmapLayoutOptions): BitmapLayout {
    const {
        font, overflow = Overflow.NONE, wrap = true, align = HorizontalTextAlignment.LEFT, spacingX = 0,
        direction = TextDirection.AUTO, fontSize = 40, lineHeight = 48, width = 240, height = 100,
    } = options;

    const node = new Node('label');
    const transform = node.addComponent(UITransform);
    const label = node.addComponent(Label);
    // A label starts with the string "label": it is laid out once with it when the font is set.
    label.string = '';
    label.font = font;
    label.overflow = overflow;
    label.enableWrapText = wrap;
    label.horizontalAlign = align;
    label.direction = direction;
    label.spacingX = spacingX;
    label.fontSize = fontSize;
    label.lineHeight = lineHeight;
    label.string = string;
    // Assigning the font lays the label out once, in its default overflow mode, which sizes the node after the
    // text: the size of the node is set afterwards.
    transform.setContentSize(width, height);
    label.updateRenderData(true);

    const box: [number, number] = [transform.width, transform.height];
    const lettersInfo = (TextProcessing.instance as any)._lettersInfo as { char: string; hash: string; valid: boolean; x: number; y: number; line: number }[];
    const letters: BitmapLetter[] = [];
    for (let i = 0; i < getSymbolLength(string); i++) {
        const info = lettersInfo[i];
        if (info) {
            letters.push({
                char: info.char, tile: info.valid ? String.fromCodePoint(Number(info.hash)) : '', valid: info.valid,
                x: round(info.x), y: round(info.y), line: info.line,
            });
        }
    }

    const layout = label.textLayout;
    const layoutData = label.textLayoutData;

    return {
        string, overflow, wrap, align, spacingX, direction,
        box,
        parsedString: layoutData.parsedString,
        size: [round(transform.width), round(transform.height)],
        fontSize: label.actualFontSize,
        linesWidth: layout.linesWidth.map(round),
        lineIsRtl: layoutData.lineIsRtl.slice(),
        linesOffsetX: layout.linesOffsetX.map(round),
        vertices: label.renderData ? label.renderData.vertexCount : 0,
        letters,
    };
}

// The tiles of a line of a layout from left to right, by where the pen was when they were drawn. Two at the same
// place are a tile of no advance and the one after it: the one of no advance was drawn first.
// How much the tiles of a font are scaled down in a layout: the text was shrunk to fit the node
export function tileScale (layout: BitmapLayout, font: BitmapFont): number {
    return layout.fontSize / font.fontSize;
}

// Where the pen is when a letter is drawn
export function penOf (letter: BitmapLetter, tile: FontLetterDefinition, scale: number): number {
    return letter.x - tile.offsetX * scale;
}

export function placedTiles (layout: BitmapLayout, font: BitmapFont, line: number): { letter: BitmapLetter; tile: FontLetterDefinition }[] {
    const scale = tileScale(layout, font);

    return layout.letters
        .filter((letter) => letter.valid && letter.line === line)
        .map((letter) => ({ letter, tile: font.fontDefDictionary.letterDefinitions[letter.tile.codePointAt(0)!] }))
        .sort((a, b) => Math.round(penOf(a.letter, a.tile, scale) * 1000) - Math.round(penOf(b.letter, b.tile, scale) * 1000)
            || (a.tile.xAdvance === 0 ? 0 : 1) - (b.tile.xAdvance === 0 ? 0 : 1));
}

// The spaces that end a line. A line made by wrapping draws them where the letter before them is, as they take no
// room: where they are placed is left out of the comparisons.
export function hangingSpaces (layout: BitmapLayout, line: number): BitmapLetter[] {
    const text = layout.parsedString[line];
    const count = text.length - text.trimEnd().length;
    const letters = layout.letters.filter((letter) => letter.valid && letter.line === line);
    const spaces: BitmapLetter[] = [];
    for (let i = 0; i < count && letters.length > 0 && isUnicodeSpace(letters[letters.length - 1].char); i++) {
        spaces.unshift(letters.pop()!);
    }

    return spaces;
}

// The glyphs of a line of a layout: its tiles from left to right as the glyph numbers of an oracle, the marks and
// the format characters left out as the system leaves them out of its glyphs, and the spaces that end the line
export function glyphsOfLine (layout: BitmapLayout, font: BitmapFont, oracle: LayoutOracle, line: number): number[] {
    const hanging = new Set(hangingSpaces(layout, line));
    const glyphs = placedTiles(layout, font, line)
        .filter(({ letter }) => !hanging.has(letter) && !/\p{M}|\p{Cf}/u.test(letter.char))
        .map(({ letter }) => glyphOfTile(letter.tile, letter.char, oracle));

    return glyphs;
}

// The glyphs the system draws for a line without the ones it draws for the spaces that end it: at the end of the
// line, which is the start of it where it reads right to left
export function withoutEndingSpaces (glyphs: number[] | null, space: number, isRtl: boolean, count: number): number[] | null {
    const left = glyphs ? glyphs.slice() : glyphs;
    for (let i = 0; left && i < count; i++) {
        if (isRtl ? left[0] === space : left[left.length - 1] === space) {
            if (isRtl) { left.shift(); } else { left.pop(); }
        }
    }

    return left;
}

// The widths of the node and the ways of laying out a text the lines of a wrapped text are examined with: the
// overflow, whether the text wraps, and the direction of the paragraphs. A label in Overflow.NONE does not wrap.
export const WRAPPED_WIDTHS = [40, 90, 150, 240];
// A label in Overflow.NONE does not wrap: the ways all wrap, except the last, which lays a long line out in one piece.
export const WRAPPED_CASES: [Overflow, boolean, TextDirection][] = [
    [Overflow.RESIZE_HEIGHT, true, TextDirection.AUTO],
    [Overflow.CLAMP, true, TextDirection.AUTO],
    [Overflow.SHRINK, true, TextDirection.AUTO],
    [Overflow.RESIZE_HEIGHT, true, TextDirection.LTR],
    [Overflow.CLAMP, true, TextDirection.RTL],
    [Overflow.SHRINK, true, TextDirection.RTL],
    [Overflow.CLAMP, false, TextDirection.RTL],
];

// The strings of a fixture whose wrapped layouts are examined: every other one, which keeps the fixture of their
// lines small
export function wrappedStrings (strings: { text: string }[]): { text: string }[] {
    return strings.filter((_, index) => index % 2 === 0);
}

// The layouts of a text the lines of a wrapped text are examined with
export function wrappedLayouts (text: string, font: BitmapFont): BitmapLayout[] {
    const layouts: BitmapLayout[] = [];
    for (const width of WRAPPED_WIDTHS) {
        for (const [overflow, wrap, direction] of WRAPPED_CASES) {
            layouts.push(layoutBitmap(text, { font, overflow, wrap, direction, width }));
        }
    }

    return layouts;
}

// What the system draws a line of text with, as the lines oracle wrote it: the glyphs of the line from left to
// right, its marks left out. A line the system draws letters of with one glyph of the font's own, which no
// character stands for, has null.
export interface LinesOracle {
    auto: Record<string, number[] | null>;
    // The lines whose place in the line a neutral character takes follows the direction forced, by the line with a
    // right-to-left mark or a left-to-right mark before it. A line that is not in it is drawn the same way with
    // its direction forced.
    forced: Record<string, number[] | null>;
}

export function readLinesOracle (name: string): LinesOracle {
    const file = name.replace('-40.json', '-40-lines.json');

    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'arabic-layout', file), 'utf8'));
}

// What the system draws a line of text with when the direction of the line is `direction`
export function lineGlyphsOfSystem (lines: LinesOracle, line: string, direction: TextDirection): number[] | null {
    if (direction === TextDirection.LTR || direction === TextDirection.RTL) {
        const key = `${direction === TextDirection.RTL ? '\u200F' : '\u200E'}${line}`;
        if (key in lines.forced) {
            return lines.forced[key];
        }
    }

    return lines.auto[line];
}

// What the system draws the strings of a fixture with, as the layout oracle wrote it
export interface LayoutOracle {
    font: string;
    postScriptName: string;
    size: number;
    ascent: number;
    descent: number;
    // the advance of a glyph by its number
    advance: Record<string, number>;
    box: Record<string, [number, number, number, number]>;
    // the glyph of a character drawn alone, by its code point
    alone: Record<string, number>;
    // the glyph of a letter in a form, by "<letter>,<form>"
    forms: Record<string, number>;
    // the glyphs of a text from left to right, line by line, its marks left out; `ligatures`: the lines in which
    // the system draws letters with one glyph of the font's own that no character stands for
    strings: { text: string; lines: number[][]; ligatures?: number[] }[];
}

export function readLayoutOracle (name: string): LayoutOracle {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'arabic-layout', name), 'utf8'));
}

// A font of the glyphs the oracle measured: a character is drawn with the glyph it has when it is alone
export function fontOfOracle (oracle: LayoutOracle): BitmapFont {
    const glyphs: Record<number, BitmapGlyph> = {};
    for (const code of Object.keys(oracle.alone)) {
        const glyph = String(oracle.alone[code]);
        if (oracle.advance[glyph] !== undefined) {
            glyphs[+code] = { advance: oracle.advance[glyph], box: oracle.box[glyph] };
        }
    }
    // a few characters of other scripts, for the ways the layout treats them
    for (const code of [0x4E2D, 0x6587, 0x6D4B, 0x8BD5, 0xFF0C, 0x3002]) {
        glyphs[code] = { advance: 40, box: [0, -4, 40, 36] };
    }

    return makeBitmapFont(glyphs, {}, oracle.size, Math.round(oracle.ascent));
}

// the letter and the form each presentation form stands for, by its code point
export const PRESENTATION: Record<number, [number, number]> = {};
for (let base = 0x0600; base < 0x0900; base++) {
    for (const form of [0, 1, 2, 3]) {
        const codePoint = getPresentationForm(base, form);
        if (codePoint > 0) {
            PRESENTATION[codePoint] = [base, form];
        }
    }
}

// The ligatures of a lam: their isolated and final form, and the form -1, -2 they are written as in the forms of
// an oracle, then -3, -4 and so on for each of the alefs with a hamza or a madda
const LAM = 0x0644;
export const LAM_ALEF: [number, number, number, number][] = [
    [0xFEFB, 0xFEFC, 0x0627, -1],
    [0xFEF5, 0xFEF6, 0x0622, -3],
    [0xFEF7, 0xFEF8, 0x0623, -5],
    [0xFEF9, 0xFEFA, 0x0625, -7],
];

// The glyph a tile of the font of an oracle stands for: the one the system gives the letter in the form the
// tile has, or the one of the character itself when the tile is the character of the text
export function glyphOfTile (tile: string, text: string, oracle: LayoutOracle): number {
    const codePoint = tile.codePointAt(0)!;
    const ligature = LAM_ALEF.find((entry) => entry[0] === codePoint || entry[1] === codePoint);
    const presentation = ligature
        ? [LAM, ligature[3] - (ligature[1] === codePoint ? 1 : 0)]
        : (tile !== text ? PRESENTATION[codePoint] : undefined);

    return presentation ? oracle.forms[`${presentation[0]},${presentation[1]}`] : oracle.alone[codePoint];
}
