/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated engine source code (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 copies of the Software, and to permit persons to whom the Software is
 furnished to do so, subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/
import { FontAtlas, FontLetterDefinition } from '../../assets/bitmap-font';
import { HorizontalTextAlignment, TextDirection } from '../../components/label';
import {
    getBidiClass,
    getCodePointAt,
    getFirstStrongDirection,
    getJoiningType,
    isContextualWordChar,
} from '../../utils/text-characters';
import { getBitmapGlyph } from '../../utils/text-joining';
import { getMirroredUnit, getVisualOrder, hasRightToLeftUnit, resolveBidiLevels } from '../../utils/text-bidi';
import { contextTakesDirection, setContextDirection } from '../../utils/text-direction';
import {
    getSymbolAt,
    getSymbolLength,
    isUnicodeSpace,
    safeMeasureText,
} from '../../utils/text-utils';
import {
    fitsLetterAtlas,
    getLetterKey,
    measureLetterWidth,
    shareLabelInfo,
} from './font-utils';
import type { TextLayout } from './text-layout';
import type { TextOutputLayoutData } from './text-output-data';
import type { TextStyle } from './text-style';

// The units a string is laid out in, in the multiple quad modes: a symbol each, or a word in CacheMode.CHAR.
// `starts` and `lengths` are null when every unit is one symbol at its own index; `glyphs` holds the character of the
// tile of each unit of a bitmap font, which is the form a letter of the Arabic block takes from the letters next to
// it, or '' when the unit is drawn by the tile of the unit before it.
export interface ITextUnits {
    texts: string[];
    starts: number[] | null;
    lengths: number[] | null;
    glyphs: string[] | null;
    joining?: { text: string }[] | null;
}

// A unit placed on the line being laid out, as its position may still change once the line is complete
export interface ILineUnit {
    letterIndex: number;
    text: string;
    shift: number;      // where the tile starts, relative to the start of the advance
    advance: number;    // with the letter spacing
    width: number;
    kerning: number;    // the kerning given before the letter, between it and the one before it in the text
}

// The part of a laid out letter the order of a line changes
export interface ILetterLayoutInfo {
    hash: string;
    x: number;
}

// The state of the layout of one text that needs the right-to-left rules: a text without any right-to-left unit,
// explicit direction control or joining letter has none of it.
export interface IRtlLayoutState {
    active: boolean;
    needsBidi: boolean;
    needsShaping: boolean;
    drawnFromEnd: boolean[];
    runFirst: number;
    lineRtl: boolean;
    tokenPens: number[];
    tokenRuns: number[];
    tokenEndsLine: boolean;
    lineStart: number;
}

// What a text needs of the right-to-left rules, decided in one look over its characters
export interface ITextAnalysis {
    paragraphsDirection: boolean[];
    needsBidi: boolean;
    needsShaping: boolean;
}

// A mark at the start of a text gives the text the direction of the mark on a platform that lays a text out from its
// first strong character.
const RIGHT_TO_LEFT_MARK = '\u200F';
const LEFT_TO_RIGHT_MARK = '\u200E';

export function createRtlLayoutState (): IRtlLayoutState {
    return {
        active: false,
        needsBidi: false,
        needsShaping: false,
        drawnFromEnd: [],
        runFirst: -1,
        lineRtl: false,
        tokenPens: [],
        tokenRuns: [],
        tokenEndsLine: false,
        lineStart: 0,
    };
}

// Whether a font has a tile for a character
function hasTile (fontAtlas: FontAtlas, text: string): boolean {
    return fontAtlas.getLetterDefinitionForChar(text, shareLabelInfo) != null;
}

// LRE, RLE, LRO, RLO, PDF, LRI, RLI, FSI or PDI.
export function isExplicitDirectionCode (codePoint: number): boolean {
    return (codePoint >= 0x202A && codePoint <= 0x202E) || (codePoint >= 0x2066 && codePoint <= 0x2069);
}

// Whether each paragraph of the text reads right to left, in the order of the paragraphs
export function getParagraphsDirection (text: string, direction: TextDirection): boolean[] {
    const paragraphs = text.split('\n');
    if (direction === TextDirection.RTL) {
        return paragraphs.map(() => true);
    }
    if (direction === TextDirection.LTR) {
        return paragraphs.map(() => false);
    }

    return paragraphs.map((paragraph) => getFirstStrongDirection(paragraph) === 'rtl');
}

// Whether a paragraph reads right to left, with the direction set on the component.
export function isParagraphRtl (paragraph: string, direction: TextDirection): boolean {
    return direction === TextDirection.RTL
        || (direction === TextDirection.AUTO && getFirstStrongDirection(paragraph) === 'rtl');
}

// What the layout of a text needs of the right-to-left rules: the direction of each paragraph, whether the order of
// a line may differ from the order of its text, and whether the letters of a bitmap font may take forms from the
// letters next to them.
export function analyzeLayoutText (text: string, style: TextStyle, layout: TextLayout): ITextAnalysis {
    const paragraphsDirection = getParagraphsDirection(text, layout.direction);
    let needsBidi = paragraphsDirection.some((isRtl) => isRtl);
    const bitmap = style.fntConfig != null;
    let hasContextual = false;
    if (!needsBidi || bitmap) {
        for (let i = 0; i < text.length;) {
            const codePoint = getCodePointAt(text, i);
            i += codePoint > 0xFFFF ? 2 : 1;
            if (!needsBidi) {
                const charClass = getBidiClass(codePoint);
                if (charClass === 'R' || charClass === 'AL' || charClass === 'AN' || isExplicitDirectionCode(codePoint)) {
                    needsBidi = true;
                }
            }
            if (bitmap && !hasContextual && isContextualWordChar(codePoint)) {
                hasContextual = true;
            }
            if (needsBidi && (!bitmap || hasContextual)) {
                break;
            }
        }
    }

    return {
        paragraphsDirection,
        needsBidi,
        needsShaping: bitmap && hasContextual,
    };
}

// Sets the direction of the context for a paragraph and tells whether the paragraph is right-to-left.
export function resolveParagraphDirection (
    context: CanvasRenderingContext2D,
    paragraph: string,
    direction: TextDirection,
): boolean {
    const isRtl = isParagraphRtl(paragraph, direction);
    setContextDirection(context, isRtl ? 'rtl' : 'ltr');

    return isRtl;
}

export function setLineDirection (context: CanvasRenderingContext2D, isRtl: boolean): void {
    setContextDirection(context, isRtl ? 'rtl' : 'ltr');
}

// The alignment a line is anchored with. A left aligned right-to-left line that is wider than the node is anchored at
// the right edge instead, so the beginning of the text is what stays visible, as browsers do for overflowing lines.
export function getLineAlign (
    context: CanvasRenderingContext2D,
    lineIndex: number,
    style: TextStyle,
    layout: TextLayout,
    outputLayoutData: TextOutputLayoutData,
): number {
    if (outputLayoutData.lineIsRtl[lineIndex] && layout.horizontalAlign === HorizontalTextAlignment.LEFT as number) {
        const lineWidth = safeMeasureText(context, outputLayoutData.parsedString[lineIndex], style.fontDesc);
        if (lineWidth > outputLayoutData.canvasSize.width - outputLayoutData.canvasPadding.width) {
            return HorizontalTextAlignment.RIGHT as number;
        }
    }

    return layout.horizontalAlign;
}

// The text of a line as it is given to the platform canvas. The context is set the direction of the line, and a
// context that does not take it lays the line out from its first strong character, so a line whose first strong
// character reads the other way starts with a mark of the direction of the line instead, which such a context does
// follow. A text without a strong character reads left to right there. The mark takes no room.
export function getPlatformText (context: CanvasRenderingContext2D, text: string, isRtl: boolean): string {
    if (text === '' || contextTakesDirection(context)) {
        return text;
    }

    const readsRightToLeft = getFirstStrongDirection(text) === 'rtl';
    if (readsRightToLeft === isRtl) {
        return text;
    }

    return (isRtl ? RIGHT_TO_LEFT_MARK : LEFT_TO_RIGHT_MARK) + text;
}

// The units a string is laid out in, in the multiple quad modes: a symbol each, except in CacheMode.CHAR where
// the word of a script whose letters join each other when drawn is one unit, as the word has to be drawn as a
// whole. A word that is wider than a line is cut where it fits, and a word the atlas has no room for is left
// to its symbols.
export function splitTextUnits (text: string, style: TextStyle, layout: TextLayout): ITextUnits {
    const count = getSymbolLength(text);
    if (style.fntConfig != null) {
        // a bitmap font has a glyph for each symbol
        const texts = new Array<string>(count);
        for (let i = 0; i < count; i++) {
            texts[i] = getSymbolAt(text, i);
        }

        return { texts, starts: null, lengths: null, glyphs: new Array<string>(count) };
    }

    const texts: string[] = [];
    let starts: number[] | null = null;
    let lengths: number[] | null = null;
    let symbols: string[] | null = null;
    for (let start = 0; start < count;) {
        const symbol = symbols ? symbols[start] : getSymbolAt(text, start);
        if (!isContextualWordChar(getCodePointAt(symbol, 0))) {
            if (starts && lengths) {
                starts.push(start);
                lengths.push(1);
            }
            texts.push(symbol);
            start++;
            continue;
        }

        // the symbols of the string, to take the word out of them
        if (!symbols) {
            symbols = texts.slice();
            for (let i = start; i < count; i++) {
                symbols.push(getSymbolAt(text, i));
            }
            starts = [];
            lengths = [];
            for (let i = 0; i < start; i++) {
                starts.push(i);
                lengths.push(1);
            }
        }

        let end = start + 1;
        while (end < count && isContextualWordChar(getCodePointAt(symbols[end], 0))) {
            end++;
        }

        // whether a part of the word fits in a line of its own, at the size the text is drawn, and in the letter
        // atlas: a tile wider or taller than the atlas cannot be made for it
        const wordSymbols = symbols;
        const fitsPiece = (from: number, to: number): boolean => {
            const piece = wordSymbols.slice(from, to).join('');
            const fitsLine = !layout.wrapping || layout.maxLineWidth <= 0
                || measureLetterWidth(piece, shareLabelInfo) * style.bmfontScale
                    - shareLabelInfo.margin <= layout.maxLineWidth;
            return fitsLine && fitsLetterAtlas(piece, shareLabelInfo);
        };

        let pieceStart = start;
        while (pieceStart < end) {
            let pieceEnd = end;
            if (!fitsPiece(pieceStart, end)) {
                // the longest part that fits, at least one symbol
                let low = pieceStart + 1;
                let high = end - 1;
                while (low <= high) {
                    const middle = (low + high) >> 1;
                    if (fitsPiece(pieceStart, middle)) {
                        low = middle + 1;
                    } else {
                        high = middle - 1;
                    }
                }

                pieceEnd = Math.max(pieceStart + 1, high);
                // a combining mark stays on the letter before it
                while (pieceEnd < end && getBidiClass(getCodePointAt(symbols[pieceEnd], 0)) === 'NSM') {
                    pieceEnd++;
                }
            }

            const piece = symbols.slice(pieceStart, pieceEnd).join('');
            if (shareLabelInfo.fontAtlas!.getLetterDefinitionForChar(piece, shareLabelInfo)) {
                texts.push(piece);
                starts!.push(pieceStart);
                lengths!.push(pieceEnd - pieceStart);
            } else {
                // the atlas has no room for it: its symbols are laid out one by one
                for (let i = pieceStart; i < pieceEnd; i++) {
                    texts.push(symbols[i]);
                    starts!.push(i);
                    lengths!.push(1);
                }
            }

            pieceStart = pieceEnd;
        }

        start = end;
    }

    return { texts, starts, lengths, glyphs: null };
}

// The tile a unit of a bitmap font is drawn with: a letter of the Arabic block takes its form from the units
// next to it, from the start of its line at `lineStart`, and takes its final form when `isLast`, which ends
// the line. The character of the tile is kept with the unit for the vertex data.
export function getUnitTile (
    state: IRtlLayoutState,
    units: ITextUnits,
    index: number,
    lineStart: number,
    isLast: boolean,
    fontAtlas: FontAtlas,
): FontLetterDefinition | null {
    let glyph = units.texts[index];
    if (state.needsShaping) {
        let joining = units.joining;
        if (!joining) {
            joining = units.texts.map((unitText) => ({ text: unitText }));
            units.joining = joining;
        }
        glyph = getBitmapGlyph(joining, index, lineStart, isLast ? index + 1 : units.texts.length, (text) => hasTile(fontAtlas, text));
    }
    if (units.glyphs) {
        units.glyphs[index] = glyph;
    }

    return glyph === '' ? null : fontAtlas.getLetterDefinitionForChar(glyph, shareLabelInfo);
}

// The units a line draws from their end. A line that reads left to right draws a run that reads right to
// left from its end: where a letter of the run is drawn follows the letters after it, not only the ones before.
export function getUnitsDrawnFromEnd (units: ITextUnits, paragraphsDirection: boolean[]): boolean[] {
    const drawnFromEnd: boolean[] = [];
    const unitTexts = units.texts;
    let start = 0;
    for (let paragraph = 0; start < unitTexts.length; paragraph++) {
        let end = start;
        while (end < unitTexts.length && unitTexts[end] !== '\n') {
            end++;
        }

        const texts = unitTexts.slice(start, end);
        if (paragraphsDirection[paragraph] === false && hasRightToLeftUnit(texts)) {
            const levels = resolveBidiLevels(texts, false);
            for (let i = 0; i < levels.length;) {
                if (levels[i] === 0) {
                    i++;
                    continue;
                }

                let runEnd = i;
                while (runEnd < levels.length && levels[runEnd] > 0) {
                    runEnd++;
                }

                // a run with letters that read right to left is turned around, the numbers inside it with it
                if (levels.slice(i, runEnd).some((level) => level % 2 === 1)) {
                    for (let j = i; j < runEnd; j++) {
                        drawnFromEnd[start + j] = true;
                    }
                }
                i = runEnd;
            }
        }
        start = end + 1;
    }

    return drawnFromEnd;
}

// Notes that the unit at `index` is placed on the line being laid out, for the run of units that are drawn
// from the end of the line: the units of a line that reads right to left all are, and in a line that reads
// left to right the units of a run that reads right to left are, following each other.
export function enterLine (state: IRtlLayoutState, index: number): void {
    if (!state.drawnFromEnd[index] && !state.lineRtl) {
        state.runFirst = -1;
    } else if (state.runFirst < 0) {
        state.runFirst = index;
    }
}

// Whether the unit at `index` of a bitmap font, drawn with `letterDef` where the pen is, ends past the right
// edge of the line. The ink of the tile decides for a letter that is drawn from the start of the line. A
// letter that is drawn from the end of the line, or of a run in the line, is placed from where the pen is
// after it, with what the ink of the first letter of the line, or of the run, goes past its advance: the pen
// after the letter decides. In a line that reads left to right the letter has to fit both ways, as the line
// is ordered from its units and a neutral character at the start or the end of the line may be drawn either
// way. `state.runFirst` is the first unit of the run the unit is in.
export function endsPastLine (
    state: IRtlLayoutState | null,
    units: ITextUnits,
    index: number,
    pen: number,
    letterDef: FontLetterDefinition,
    style: TextStyle,
    layout: TextLayout,
): boolean {
    // A space takes no room at the end of a line, and a mark stays on the letter it belongs to.
    if (layout.maxLineWidth <= 0 || isUnicodeSpace(units.texts[index])
        || (letterDef.xAdvance <= 0 && getJoiningType(getCodePointAt(units.texts[index], 0)) === 'T')) {
        return false;
    }

    if (!state || (!state.drawnFromEnd[index] && !state.lineRtl)) {
        return pen + (letterDef.offsetX + letterDef.w) * style.bmfontScale > layout.maxLineWidth;
    }

    if (!state.lineRtl && pen + (letterDef.offsetX + letterDef.w) * style.bmfontScale > layout.maxLineWidth) {
        return true;
    }

    // a unit that stands on its own, a space or a line break, is not measured: its tile hangs over by nothing
    const runFirst = state.runFirst >= 0 ? state.runFirst : index;
    const glyph = units.glyphs ? units.glyphs[runFirst] : undefined;
    const first = glyph ? (shareLabelInfo.fontAtlas as FontAtlas).getLetterDefinitionForChar(glyph, shareLabelInfo) : null;
    const overhang = first ? Math.max(0, first.offsetX + first.w - first.xAdvance) : 0;

    return pen + (letterDef.xAdvance + overhang) * style.bmfontScale > layout.maxLineWidth;
}

// Lays the units of a completed line out in the order they are read in when the line reads right to left, or
// holds a run that does, and returns the right edge of the line. A line that only reads left to right keeps
// the positions its units were given. The spaces that end a line made by wrapping take no room. A line of a
// paragraph that reads right to left is ordered by the direction of the paragraph even where it holds no
// letter that does: a bracket on its own is drawn mirrored.
export function orderLine (
    lineUnits: ILineUnit[],
    isRtl: boolean,
    letterRight: number,
    style: TextStyle,
    layout: TextLayout,
    hangingEnd: boolean,
    lettersInfo: ILetterLayoutInfo[],
): number {
    if (lineUnits.length === 0 || (!isRtl && !hasRightToLeftUnit(lineUnits.map((unit) => unit.text)))) {
        return letterRight;
    }

    let firstHanging = lineUnits.length;
    while (hangingEnd && firstHanging > 0 && isUnicodeSpace(lineUnits[firstHanging - 1].text)) {
        firstHanging--;
    }

    const levels = resolveBidiLevels(lineUnits.map((unit) => unit.text), isRtl);
    const order = getVisualOrder(levels);
    const fontAtlas = shareLabelInfo.fontAtlas!;
    let x = 0;
    for (let i = 0; i < order.length; i++) {
        const unitIndex = order[i];
        const unit = lineUnits[unitIndex];
        // Direction controls take part in the ordering but have no quad or advance.
        if (unit.letterIndex < 0) {
            continue;
        }
        const info = lettersInfo[unit.letterIndex];
        let shift = unit.shift;
        let advance = unit.advance;
        let width = unit.width;
        if (levels[unitIndex] % 2 === 1) {
            // a bracket is drawn mirrored in a run that reads right to left
            const mirrored = getMirroredUnit(unit.text);
            const definition = mirrored !== unit.text ? fontAtlas.getLetterDefinitionForChar(mirrored, shareLabelInfo) : null;
            if (definition) {
                info.hash = getLetterKey(mirrored, shareLabelInfo);
                shift = definition.offsetX * style.bmfontScale - shareLabelInfo.margin;
                advance = definition.xAdvance * style.bmfontScale + layout.spacingX;
                width = definition.w * style.bmfontScale;
            }
        }

        info.x = x + shift;
        if (unitIndex < firstHanging) {
            letterRight = info.x + width;
            // The kerning of a bitmap font lies between a letter and the one after it in the text. A line that
            // is ordered places the tiles from where the pen is, so the kerning is given here: between the two
            // letters next to each other on the line, whichever of them is drawn first.
            const next = i + 1 < order.length ? order[i + 1] : -1;
            if (next === unitIndex + 1) {
                x += lineUnits[next].kerning;
            } else if (next === unitIndex - 1) {
                x += unit.kerning;
            }
            x += advance;
        }
    }

    return letterRight;
}

// Where a word of a bitmap font is cut and the text wraps, the line ends with the last letter that fits as the last
// one of the line, in the form that makes it: the letter that did not fit inside the word may fit there, as its
// form may be narrower, and a letter that fitted inside the word may not, as its form may be wider. The letters
// after it start the next line with the marks on them, where they take their forms inside a word. A text that does
// not wrap is cut where the line ends all the same, but the letters after the cut go on on the same line: the cut
// is no line end. Returns the length of the token, and sets `state.tokenEndsLine` when the cut ends the line.
export function adjustCutToken (
    state: IRtlLayoutState,
    units: ITextUnits,
    unitIndex: number,
    len: number,
    style: TextStyle,
    layout: TextLayout,
    fontAtlas: FontAtlas,
): number {
    if (!state.needsShaping || !layout.wrapping) {
        return len;
    }

    state.tokenEndsLine = true;
    let last = unitIndex + len;
    for (;;) {
        // the marks after a letter belong to it
        while (last > unitIndex && getJoiningType(getCodePointAt(units.texts[last], 0)) === 'T') {
            last--;
        }

        // The ligature was already measured at its first letter. Keep its entire
        // range when backing up from the first letter that overflowed.
        if (last < unitIndex + len && units.glyphs![last] === '') {
            return len;
        }
        const letterDef = getUnitTile(state, units, last, state.lineStart, true, fontAtlas);
        if (last === unitIndex) {
            break;
        }

        state.runFirst = state.tokenRuns[last - unitIndex - 1];
        // nil for a letter that is drawn by the tile of a ligature before it: the letter that starts the
        // ligature is the one that has to fit
        if (letterDef && !endsPastLine(state, units, last, state.tokenPens[last - unitIndex - 1], letterDef, style, layout)) {
            // The marks after the letter belong to it: they stay on the line, and their tiles have to be chosen with
            // the letter they stand on.
            let end = last + 1;
            while (end < units.texts.length && getJoiningType(getCodePointAt(units.texts[end], 0)) === 'T') {
                getUnitTile(state, units, end, state.lineStart, false, fontAtlas);
                end++;
            }
            len = Math.max(len, end - unitIndex);
            break;
        }

        len = last - unitIndex;
        last--;
    }

    return len;
}
