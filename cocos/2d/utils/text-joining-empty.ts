/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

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

// The tile a unit of a bitmap font is drawn with, for a build in which the rtl-text feature is left out: it takes the
// place of `text-joining.ts` then (`cc.config.json`), so it has to export the same names with the same signatures,
// which a test puts to the proof. No letter takes a form from the letters next to it there: every unit is drawn with
// the tile of its own text, as `getBitmapGlyph` answers for a letter that does not join.

// A unit of a text as its letters are given their forms: what a unit is on its own.
export interface IJoiningUnit {
    text: string;
}

export function getBitmapGlyph (
    units: readonly IJoiningUnit[],
    index: number,
    from: number,
    to: number,
    hasGlyph: (text: string) => boolean,
): string {
    return units[index].text;
}
