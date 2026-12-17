import { UITransform } from "../../cocos/2d";
import { HorizontalTextAlignment, Label, Overflow, TextDirection } from "../../cocos/2d/components";
export { HorizontalTextAlignment };
import { FontLetterDefinition } from "../../cocos/2d/assets/bitmap-font";
import { Batcher2D } from "../../cocos/2d/renderer/batcher-2d";
import { getLetterKey, LetterAtlas, shareLabelInfo } from "../../cocos/2d/assembler/label/font-utils";
import { TextProcessing } from "../../cocos/2d/assembler/label/text-processing";
import { getSymbolLength } from "../../cocos/2d/utils/text-utils";
import { Node, director } from "../../exports/base";

// The environment of the tests of the layout of text in cache mode CHAR: there is no canvas to draw a letter
// with, and no graphics device to upload its texture to.

export const round = (v: number): number => Math.round(v * 1000) / 1000;

// The size of the font a context is set to: its font is honoured, as a measurement taken with another font than
// the one of the label gives the width of another text.
function fontSizeOf (font: string): number {
    return parseFloat((/(\d+(?:\.\d+)?)px/.exec(font) || ['40'])[0]) || 40;
}

// A font whose characters have different widths, so that a change in the order or the width of the letters shows.
// The widths are the ones at 40 px.
export function measureText (text: string): number {
    let width = 0;
    for (const character of text) {
        const codePoint = character.codePointAt(0)!;
        if (codePoint > 0xFFFF) { width += 24; }
        else if (codePoint >= 0x2E80) { width += 20; }
        else if ((codePoint >= 0x0300 && codePoint <= 0x036F) || (codePoint >= 0x064B && codePoint <= 0x065F)) { width += 4; }
        else if (/[0-9]/.test(character)) { width += 8; }
        else if (/[A-Za-z]/.test(character)) { width += 10; }
        else if (character === ' ') { width += 5; }
        else { width += 6; }
    }

    return width;
}

// The text each tile of the letter atlas holds, by the key of the tile.
export const tileTexts: Map<string, string> = new Map();

// How many tiles have been put into the letter atlas so far: a tile is put in again when it is made anew.
let tileInserts = 0;

export function insertedTiles (): number {
    return tileInserts;
}

// The letters the letter atlas has no room for, whatever they are.
let fullFor: ((text: string) => boolean) | null = null;

export function setAtlasFullFor (filter: ((text: string) => boolean) | null): void {
    fullFor = filter;
}

// The tile of a letter of the atlas, found by the text it holds: the key of a tile holds the font of its label,
// which the label gives back once it is laid out
export function tileOf (letter: string): FontLetterDefinition | undefined {
    const atlas = shareLabelInfo.fontAtlas as LetterAtlas | null;
    for (const [key, text] of tileTexts) {
        if (text === letter && atlas) {
            // a tile that is not in the atlas any more was made for another scale of the view
            const tile = atlas.fontDefDictionary.letterDefinitions[key];
            if (tile) {
                return tile;
            }
        }
    }

    return undefined;
}

export function installCharLayoutEnv (): void {
    // @ts-expect-error
    director.root!._batcher = new Batcher2D(director.root!);

    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
        const element = this as HTMLCanvasElement & { __context2d?: object };
        if (!element.__context2d) {
            const context2d = {
                font: '10px sans-serif', direction: 'ltr', textAlign: 'left', textBaseline: 'alphabetic',
                fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, lineJoin: 'miter', shadowColor: 'transparent',
                shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
                measureText (text: string): { width: number } {
                    return { width: measureText(text) * fontSizeOf(context2d.font) / 40 };
                },
                fillText (): void {}, strokeText (): void {}, clearRect (): void {}, fillRect (): void {},
                save (): void {}, restore (): void {},
            };
            element.__context2d = context2d;
        }

        return element.__context2d;
    } as any);

    // There is no graphics device here: keep the measured size of a tile and skip the upload.
    jest.spyOn(LetterAtlas.prototype, 'insertLetterTexture').mockImplementation(function (this: LetterAtlas, tile: any) {
        if (fullFor && fullFor(tile.char)) {
            return null;
        }

        const definition = new FontLetterDefinition();
        definition.u = 0; definition.v = 0; definition.valid = true;
        definition.w = tile.width - 2; definition.h = tile.height - 2;
        definition.xAdvance = definition.w; definition.offsetY = tile.offsetY;
        this.fontDefDictionary.addLetterDefinitions(tile.hash, definition);
        tileTexts.set(tile.hash, tile.char);
        tileInserts++;

        return definition;
    } as any);
}

// The texts the layout of a label is examined with, as [name, text]
export const CHAR_LAYOUT_TEXTS: [string, string][] = [
    ['empty', ''],
    ['newlines', '\n\n'],
    ['hello', 'Hello, World!'],
    ['sentence', 'The quick brown fox jumps over the lazy dog'],
    ['numbers', '12345 67.89%, +12 -3 (1) [2] {3}'],
    ['crlf', 'a\r\nb\nc'],
    ['spaces', '  leading and trailing  '],
    ['cjk', '中文测试，标点。'],
    ['mixed', '中文English混排123'],
    // a symbol outside the basic multilingual plane takes two UTF-16 units, and the family takes eleven for seven
    ['emoji', 'emoji \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466} and \u{1F43B} end'],
    ['combining', 'e\u0301 and a\u030A with accents'],
];

// The overflows the layout is examined with, and whether the text wraps, as [overflow, wrap]
export const CHAR_LAYOUT_OVERFLOWS: [Overflow, boolean][] = [
    [Overflow.NONE, true], [Overflow.CLAMP, false], [Overflow.CLAMP, true],
    [Overflow.RESIZE_HEIGHT, true], [Overflow.SHRINK, true],
];

export interface CharLayoutOptions {
    overflow?: Overflow;
    wrap?: boolean;
    align?: HorizontalTextAlignment;
    spacingX?: number;
    direction?: TextDirection;
    fontSize?: number;
    // the size of the node
    width?: number;
    height?: number;
    // runs right before the label is laid out
    beforeUpdate?: () => void;
}

export interface CharLetter {
    // the text of the unit the letter is the first symbol of
    char: string;
    // the text of the tile drawn for the letter
    tile: string;
    valid: boolean;
    x: number;
    y: number;
    line: number;
}

export interface CharLayout {
    string: string;
    overflow: Overflow;
    wrap: boolean;
    align: HorizontalTextAlignment;
    spacingX: number;
    direction: TextDirection;
    // the size of the node the text was laid out in
    box: [number, number];
    parsedString: string[];
    size: [number, number];
    fontSize: number;
    linesWidth: number[];
    lineIsRtl: boolean[];
    linesOffsetX: number[];
    letters: CharLetter[];
}

export function layoutChar (string: string, options: CharLayoutOptions = {}): CharLayout {
    const {
        overflow = Overflow.NONE, wrap = true, align = HorizontalTextAlignment.LEFT, spacingX = 0,
        direction = TextDirection.AUTO, fontSize = 40, width = 120, height = 60, beforeUpdate,
    } = options;

    const node = new Node('label');
    const transform = node.addComponent(UITransform);
    const label = node.addComponent(Label);
    // A label starts with the string "label": it is laid out once with it when the cache mode is set, which would
    // put tiles of its letters into the atlas.
    label.string = '';
    label.cacheMode = Label.CacheMode.CHAR;
    label.overflow = overflow;
    label.enableWrapText = wrap;
    label.horizontalAlign = align;
    label.direction = direction;
    label.spacingX = spacingX;
    label.fontSize = fontSize;
    label.string = string;
    // Assigning the cache mode lays the label out once, in its default overflow mode, which sizes the node after
    // the text: the size of the node is set afterwards.
    transform.setContentSize(width, height);
    if (beforeUpdate) {
        beforeUpdate();
    }
    label.updateRenderData(true);

    const box: [number, number] = [transform.width, transform.height];
    const lettersInfo = (TextProcessing.instance as any)._lettersInfo as { char: string; hash: string; valid: boolean; x: number; y: number; line: number }[];
    const letters: CharLetter[] = [];
    for (let i = 0; i < getSymbolLength(string); i++) {
        const info = lettersInfo[i];
        if (info) {
            letters.push({
                char: info.char, tile: tileTexts.get(info.hash) ?? '', valid: info.valid,
                x: round(info.x), y: round(info.y), line: info.line,
            });
        }
    }

    const layout = label.textLayout;
    const layoutData = label.textLayoutData;

    return {
        string, overflow, wrap, align, spacingX, direction,
        box,
        parsedString: label.textLayoutData.parsedString,
        size: [round(transform.width), round(transform.height)],
        fontSize: label.actualFontSize,
        linesWidth: layout.linesWidth.map(round),
        lineIsRtl: layoutData.lineIsRtl.slice(),
        linesOffsetX: layout.linesOffsetX.map(round),
        letters,
    };
}
