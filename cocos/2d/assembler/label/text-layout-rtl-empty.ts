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
import type { FontAtlas, FontLetterDefinition } from '../../assets/bitmap-font';
import type { TextDirection } from '../../components/label';
import { getSymbolAt, getSymbolLength, isUnicodeSpace } from '../../utils/text-utils';
import { shareLabelInfo } from './font-utils';
import type { TextLayout } from './text-layout';
import type { TextOutputLayoutData } from './text-output-data';
import type { TextStyle } from './text-style';

// The layout of a text for a build in which the rtl-text feature is left out: it takes the place of
// `text-layout-rtl.ts` then (`cc.config.json`), so it has to export the same names with the same signatures, which a
// test puts to the proof. Every text is laid out left to right, letter by letter, in the order it is written.

export interface ITextUnits {
    texts: string[];
    starts: number[] | null;
    lengths: number[] | null;
    glyphs: string[] | null;
    joining?: { text: string }[] | null;
}

export interface ILineUnit {
    letterIndex: number;
    text: string;
    shift: number;
    advance: number;
    width: number;
    kerning: number;
}

export interface ILetterLayoutInfo {
    hash: string;
    x: number;
}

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

export interface ITextAnalysis {
    paragraphsDirection: boolean[];
    needsBidi: boolean;
    needsShaping: boolean;
}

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

export function getParagraphsDirection (text: string, direction: TextDirection): boolean[] {
    let count = 1;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 0x0A) {
            count++;
        }
    }

    return new Array<boolean>(count).fill(false);
}

export function isParagraphRtl (paragraph: string, direction: TextDirection): boolean {
    return false;
}

export function analyzeLayoutText (text: string, style: TextStyle, layout: TextLayout): ITextAnalysis {
    return {
        paragraphsDirection: getParagraphsDirection(text, layout.direction),
        needsBidi: false,
        needsShaping: false,
    };
}

export function resolveParagraphDirection (
    context: CanvasRenderingContext2D,
    paragraph: string,
    direction: TextDirection,
): boolean {
    return false;
}

export function setLineDirection (context: CanvasRenderingContext2D, isRtl: boolean): void {
    // no direction is set on the context: every line reads left to right
}

export function getLineAlign (
    context: CanvasRenderingContext2D,
    lineIndex: number,
    style: TextStyle,
    layout: TextLayout,
    outputLayoutData: TextOutputLayoutData,
): number {
    return layout.horizontalAlign;
}

export function getPlatformText (context: CanvasRenderingContext2D, text: string, isRtl: boolean): string {
    return text;
}

export function splitTextUnits (text: string, style: TextStyle, layout: TextLayout): ITextUnits {
    const count = getSymbolLength(text);
    const texts = new Array<string>(count);
    for (let i = 0; i < count; i++) {
        texts[i] = getSymbolAt(text, i);
    }

    return { texts, starts: null, lengths: null, glyphs: null };
}

export function getUnitTile (
    state: IRtlLayoutState,
    units: ITextUnits,
    index: number,
    lineStart: number,
    isLast: boolean,
    fontAtlas: FontAtlas,
): FontLetterDefinition | null {
    return fontAtlas.getLetterDefinitionForChar(units.texts[index], shareLabelInfo);
}

export function getUnitsDrawnFromEnd (units: ITextUnits, paragraphsDirection: boolean[]): boolean[] {
    return [];
}

export function enterLine (state: IRtlLayoutState, index: number): void {
    // every unit is drawn from the start of the line
}

export function endsPastLine (
    state: IRtlLayoutState | null,
    units: ITextUnits,
    index: number,
    pen: number,
    letterDef: FontLetterDefinition,
    style: TextStyle,
    layout: TextLayout,
): boolean {
    if (layout.maxLineWidth <= 0 || isUnicodeSpace(units.texts[index])) {
        return false;
    }

    return pen + (letterDef.offsetX + letterDef.w) * style.bmfontScale > layout.maxLineWidth;
}

export function orderLine (
    lineUnits: ILineUnit[],
    isRtl: boolean,
    letterRight: number,
    style: TextStyle,
    layout: TextLayout,
    hangingEnd: boolean,
    lettersInfo: ILetterLayoutInfo[],
): number {
    return letterRight;
}

export function adjustCutToken (
    state: IRtlLayoutState,
    units: ITextUnits,
    unitIndex: number,
    len: number,
    style: TextStyle,
    layout: TextLayout,
    fontAtlas: FontAtlas,
): number {
    return len;
}

export function isExplicitDirectionCode (codePoint: number): boolean {
    return false;
}
