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

// The characters of a text for a build in which the rtl-text feature is left out: it takes the place of
// `text-characters.ts` then (`cc.config.json`), so it has to export the same names with the same signatures, which a
// test puts to the proof. Nothing in it knows of a script that reads right to left, of line breaking by Unicode or of
// the joining of letters: every text reads left to right, every letter stands alone.
// A word is what the engine took for one before line breaking went by Unicode: a run of the characters of the class
// below, the letters of the Latin alphabet with their diacritics, the Cyrillic letters and the digits.

// The characters a word is made of, as the engine laid its lines out by it before the rtl-text feature. The class is
// given as a string: some of its characters are range ends that stand for a stretch of the alphabet.
const WORD_CLASS = 'a-zA-Z0-9ÄÖÜäöüßéèçàùêâîôûаíìÍÌïÁÀáàÉÈÒÓòóŐőÙÚŰúűñÑæÆœŒÃÂãÔõěščřžýáíéóúůťďňĚŠČŘŽÁÍÉÓÚŤżźśóńłęćąŻŹŚÓŃŁĘĆĄ-яА-ЯЁёáàảạãăắằẳẵặâấầẩẫậéèẻẽẹêếềểễệiíìỉĩịóòỏõọôốồổỗộơớờởỡợúùủũụưứừửữựýỳỷỹỵđÁÀẢẠÃĂẮẰẲẴẶÂẤẦẨẪẬÉÈẺẼẸÊẾỀỂỄỆIÍÌỈĨỊÓÒỎÕỌÔỐỒỔỖỘƠỚỜỞỠỢÚÙỦŨỤƯỨỪỬỮỰÝỲỶỸỴĐ';

const WORD_CHARACTER = new RegExp(`^[${WORD_CLASS}]`);

/**
 * @engineInternal
*/
export function isStrongRtlChar (codePoint: number): boolean {
    return false;
}

/**
 * @engineInternal
*/
// A strong left-to-right character: a character a word is made of.
export function isStrongLtrChar (codePoint: number): boolean {
    return isWordChar(codePoint);
}

/**
 * @engineInternal
*/
export function isWordChar (codePoint: number): boolean {
    return codePoint >= 0 && codePoint <= 0x10FFFF && WORD_CHARACTER.test(String.fromCodePoint(codePoint));
}

/**
 * @engineInternal
*/
export function isContextualWordChar (codePoint: number): boolean {
    return false;
}

/**
 * @engineInternal
*/
export type BidiClass = '' | 'L' | 'R' | 'AL' | 'AN' | 'EN' | 'ET' | 'ES' | 'CS' | 'WS' | 'S' | 'NSM';

/**
 * @engineInternal
*/
export function getBidiClass (codePoint: number): BidiClass {
    return isWordChar(codePoint) ? 'L' : '';
}

/**
 * @engineInternal
*/
export function getMirroredCodePoint (codePoint: number): number {
    return codePoint;
}

/**
 * @engineInternal
*/
export function isOpeningBracket (codePoint: number): boolean {
    return false;
}

/**
 * @engineInternal
*/
export type JoiningType = 'U' | 'D' | 'R' | 'C' | 'T';

/**
 * @engineInternal
*/
export function getJoiningType (codePoint: number): JoiningType {
    return 'U';
}

/**
 * @engineInternal
*/
export function getPresentationForm (codePoint: number, form: number): number {
    return codePoint;
}

/**
 * @engineInternal
*/
export function getCodePointAt (text: string, index: number): number {
    const code = text.charCodeAt(index);
    if (code >= 0xD800 && code <= 0xDBFF && index + 1 < text.length) {
        const next = text.charCodeAt(index + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) {
            return (code - 0xD800) * 0x400 + next - 0xDC00 + 0x10000;
        }
    }

    return code;
}

/**
 * @engineInternal
*/
// Every text reads left to right.
export function getFirstStrongDirection (text: string): '' | 'ltr' | 'rtl' {
    return 'ltr';
}
