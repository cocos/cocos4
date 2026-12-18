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

import { getJoiningType, getCodePointAt, getPresentationForm, JoiningType } from './text-characters';

// The form a letter takes where it stands: alone, at the end of a word, at its start, or in its middle.
const enum LetterForm {
    ISOLATED = 0,
    FINAL = 1,
    INITIAL = 2,
    MEDIAL = 3,
}

const ARABIC_LETTER_ALEF = 0x0627;
const ARABIC_LETTER_LAM = 0x0644;
const ARABIC_LETTER_HAH = 0x0647;

// The ligatures a lam makes with the alef after it: the alef, the isolated and the final form of the ligature.
const LAM_ALEF: [number, number, number][] = [
    [0x0627, 0xFEFB, 0xFEFC],
    [0x0622, 0xFEF5, 0xFEF6],
    [0x0623, 0xFEF7, 0xFEF8],
    [0x0625, 0xFEF9, 0xFEFA],
];

// The ligature the word "allah" is written with where no letter joins it: the alef, two lams and a hah.
const ALLAH_LETTERS = [ARABIC_LETTER_LAM, ARABIC_LETTER_LAM, ARABIC_LETTER_HAH];
const ALLAH_LIGATURE = 0xFDF2;

// A unit of a text as its letters are given their forms: what a unit is on its own.
export interface IJoiningUnit {
    text: string;
}

function typeOf (units: readonly IJoiningUnit[], index: number): JoiningType {
    return getJoiningType(getCodePointAt(units[index].text, 0));
}

// The index of the unit before `index`, at or after `from`, that is not transparent, -1 when there is none
function unitBefore (units: readonly IJoiningUnit[], index: number, from: number): number {
    for (let i = index - 1; i >= from; i--) {
        if (typeOf(units, i) !== 'T') {
            return i;
        }
    }

    return -1;
}

// The index of the unit after `index`, before `to`, that is not transparent, -1 when there is none
function unitAfter (units: readonly IJoiningUnit[], index: number, to: number): number {
    for (let i = index + 1; i < to; i++) {
        if (typeOf(units, i) !== 'T') {
            return i;
        }
    }

    return -1;
}

// Whether the unit at `index` makes the letter after it join it
function joinsForward (units: readonly IJoiningUnit[], index: number): boolean {
    const type = typeOf(units, index);

    return type === 'D' || type === 'C';
}

// Whether the unit at `index` makes the letter before it join it
function joinsBackward (units: readonly IJoiningUnit[], index: number): boolean {
    const type = typeOf(units, index);

    return type === 'D' || type === 'R' || type === 'C';
}

// Whether the unit at `index` joins the one before it, the transparent units between them passed over
function joinsBefore (units: readonly IJoiningUnit[], index: number, from: number): boolean {
    const before = unitBefore(units, index, from);

    return before >= 0 && joinsForward(units, before) && joinsBackward(units, index);
}

// Whether the unit at `index` joins the one after it, up to `to`
function joinsAfter (units: readonly IJoiningUnit[], index: number, to: number): boolean {
    const after = unitAfter(units, index, to);

    return joinsForward(units, index) && after >= 0 && joinsBackward(units, after);
}

// The ligature the lam at `index` makes with the alef after it, '' when it makes none: there is no alef after it
// up to `to`, or the font has no tile for the ligature in the form the lam takes
function lamAlefLigature (
    units: readonly IJoiningUnit[],
    index: number,
    from: number,
    to: number,
    hasGlyph: (text: string) => boolean,
): string {
    if (typeOf(units, index) !== 'D' || getCodePointAt(units[index].text, 0) !== ARABIC_LETTER_LAM) {
        return '';
    }

    const after = unitAfter(units, index, to);
    if (after < 0 || !joinsBackward(units, after)) {
        return '';
    }

    const ligature = LAM_ALEF.find((entry) => entry[0] === getCodePointAt(units[after].text, 0));
    if (!ligature) {
        return '';
    }

    const form = joinsBefore(units, index, from) ? ligature[2] : ligature[1];
    const text = String.fromCodePoint(form);

    return hasGlyph(text) ? text : '';
}

// The ligature the word "allah" is written with, '' when the alef at `index` does not start the word, when a
// letter joins it, or when the font has no tile for the ligature
function allahLigature (
    units: readonly IJoiningUnit[],
    index: number,
    from: number,
    to: number,
    hasGlyph: (text: string) => boolean,
): string {
    if (getCodePointAt(units[index].text, 0) !== ARABIC_LETTER_ALEF) {
        return '';
    }

    let next = index;
    for (const letter of ALLAH_LETTERS) {
        next = unitAfter(units, next, to);
        if (next < 0 || getCodePointAt(units[next].text, 0) !== letter) {
            return '';
        }
    }

    if (joinsBefore(units, index, from) || joinsAfter(units, next, to)) {
        return '';
    }

    const text = String.fromCodePoint(ALLAH_LIGATURE);

    return hasGlyph(text) ? text : '';
}

// A ligature of the letters: its character, and how many of the letters after the one it starts at it draws.
// The count is 0 when the unit at `index` starts none.
interface LetterLigature {
    text: string;
    lettersAfter: number;
}

const NO_LIGATURE: LetterLigature = { text: '', lettersAfter: 0 };

// The ligature that starts at the unit `index`: the lam of a lam with an alef after it, or the alef of the word
// "allah"
function ligatureAt (
    units: readonly IJoiningUnit[],
    index: number,
    from: number,
    to: number,
    hasGlyph: (text: string) => boolean,
): LetterLigature {
    const lamAlef = lamAlefLigature(units, index, from, to, hasGlyph);
    if (lamAlef !== '') {
        return { text: lamAlef, lettersAfter: 1 };
    }

    const allah = allahLigature(units, index, from, to, hasGlyph);

    return allah === '' ? NO_LIGATURE : { text: allah, lettersAfter: ALLAH_LETTERS.length };
}

/**
 * @engineInternal
*/
// The character of the tile a unit of a bitmap font is drawn with. Nothing shapes the text of a bitmap font,
// so a letter of the Arabic block takes its isolated, final, initial or medial form from the letters next to it,
// and the letters of a ligature take it: a lam with an alef after it, the word "allah". `units` are the units of
// the text, `from` and `to` the range of the ones on the same line: a unit outside it takes no part. `hasGlyph`
// tells whether the font has a tile for a character. A letter whose form the font has no tile for is drawn with
// the tile of the letter itself. Returns '' for a unit that is drawn by the tile of a unit before it: the alef
// of a lam-alef ligature, the two lams and the hah of "allah".
export function getBitmapGlyph (
    units: readonly IJoiningUnit[],
    index: number,
    from: number,
    to: number,
    hasGlyph: (text: string) => boolean,
): string {
    const text = units[index].text;
    const type = typeOf(units, index);
    if (type !== 'D' && type !== 'R') {
        return text;
    }

    // The unit is drawn by the tile of a ligature that starts at one of the letters before it, the nearest first
    let start = index;
    for (let passed = 0; passed < ALLAH_LETTERS.length; passed++) {
        start = unitBefore(units, start, from);
        if (start < 0) {
            break;
        }

        const ligature = ligatureAt(units, start, from, to, hasGlyph);
        if (ligature.lettersAfter > passed) {
            return '';
        }
    }

    const ligature = ligatureAt(units, index, from, to, hasGlyph);
    if (ligature.text !== '') {
        return ligature.text;
    }

    const joinsTheOneBefore = joinsBefore(units, index, from);
    const joinsTheOneAfter = joinsAfter(units, index, to);
    const form = joinsTheOneBefore
        ? (joinsTheOneAfter ? LetterForm.MEDIAL : LetterForm.FINAL)
        : (joinsTheOneAfter ? LetterForm.INITIAL : LetterForm.ISOLATED);
    const presentation = getPresentationForm(getCodePointAt(text, 0), form);
    const shaped = presentation > 0 ? String.fromCodePoint(presentation) : text;

    return hasGlyph(shaped) ? shaped : text;
}
