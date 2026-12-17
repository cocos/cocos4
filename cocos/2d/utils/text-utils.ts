/*
 Copyright (c) 2013-2016 Chukong Technologies Inc.
 Copyright (c) 2017-2023 Xiamen Yaji Software Co., Ltd.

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

import { RUNTIME_BASED } from 'internal:constants';
import { minigame } from 'pal/minigame';
import { js } from '../../core';
import { forEach } from '../../asset/asset-manager/utilities';
import { getBidiClass, getCodePointAt, isContextualWordChar, isWordChar } from './text-characters';

export const BASELINE_RATIO = 0.26;
let _BASELINE_OFFSET = 0;

if (RUNTIME_BASED) {
    _BASELINE_OFFSET = BASELINE_RATIO * 2 / 3;

    const ral = minigame.ral!;
    const featureAlphabeticeName = ral.CANVAS_CONTEXT2D_TEXTBASELINE_ALPHABETIC.name;
    const featureAlphabeticEnable = ral.CANVAS_CONTEXT2D_TEXTBASELINE_ALPHABETIC.enable;

    const defaultBaselineName = ral.CANVAS_CONTEXT2D_TEXTBASELINE_DEFAULT.name;
    const defaultIsAlphaBetic = ral.CANVAS_CONTEXT2D_TEXTBASELINE_DEFAULT.alphabetic;

    if (ral.getFeaturePropertyInt(featureAlphabeticeName) === featureAlphabeticEnable) {
        // if support alphabetic baseline, set default baseline to alphabetic
        ral.setFeaturePropertyInt(defaultBaselineName, defaultIsAlphaBetic);
        if (ral.getFeaturePropertyInt(defaultBaselineName) === defaultIsAlphaBetic) {
            // if default baseline has been successfully set to alphabetic, _BASELINE_OFFSET should be 0.
            _BASELINE_OFFSET = 0;
        }
    }
}
export const MIDDLE_RATIO = (BASELINE_RATIO + 1) / 2 - BASELINE_RATIO;
export function getBaselineOffset (): number {
    return _BASELINE_OFFSET;
}

const MAX_CACHE_SIZE = 100;

interface ICacheNode {
    key: string;
    value: number,
    prev: ICacheNode | null,
    next: ICacheNode | null
}

const pool = new js.Pool<ICacheNode>(2);
pool.get = function (): ICacheNode {
    return this._get() || {
        key: '',
        value: 0,
        prev: null,
        next: null,
    };
};

export class LRUCache {
    private count = 0;
    private limit = 0;
    private datas: Record<string, ICacheNode> = {};
    private head: ICacheNode | null = null;
    private tail: ICacheNode | null = null;

    constructor (size: number) {
        this.limit = size;
    }

    public moveToHead (node: ICacheNode): void {
        node.next = this.head;
        node.prev = null;
        if (this.head) this.head.prev = node;
        this.head = node;
        if (!this.tail) this.tail = node;
        this.count++;
        this.datas[node.key] = node;
    }

    public put (key: string, value: number): void {
        const node = pool.get();
        node!.key = key;
        node!.value = value;

        if (this.count >= this.limit) {
            const discard = this.tail;
            delete this.datas[discard!.key];
            this.count--;
            this.tail = discard!.prev;
            this.tail!.next = null;
            discard!.prev = null;
            discard!.next = null;
            pool.put(discard!);
        }
        this.moveToHead(node!);
    }

    public remove (node: ICacheNode): void {
        if (node.prev) {
            node.prev.next = node.next;
        } else {
            this.head = node.next;
        }
        if (node.next) {
            node.next.prev = node.prev;
        } else {
            this.tail = node.prev;
        }
        delete this.datas[node.key];
        this.count--;
    }

    public get (key: string): number | null {
        const node = this.datas[key];
        if (node) {
            this.remove(node);
            this.moveToHead(node);
            return node.value;
        }
        return null;
    }

    public clear (): void {
        this.count = 0;
        this.datas = {};
        this.head = null;
        this.tail = null;
    }

    public has (key: string): boolean {
        return !!this.datas[key];
    }

    public delete (key: string): void {
        const node = this.datas[key];
        this.remove(node);
    }
}

const measureCache = new LRUCache(MAX_CACHE_SIZE);

// The opening brackets and quotes of the scripts the engine supports: a line must not break after one of them.
// The table is kept here, rather than read from `text-characters`, because line breaking must not change when the
// rtl-text feature is left out of a build.
const OPENING_PUNCTUATION = new Set<number>([
    0x0028, 0x005B, 0x007B, 0x00AB, 0x00A1, 0x00BF, 0x0F3A, 0x0F3C,
    0x169B, 0x2018, 0x201A, 0x201C, 0x201E, 0x2039, 0x2045, 0x207D,
    0x208D, 0x2308, 0x230A, 0x2329, 0x2768, 0x276A, 0x276C, 0x276E,
    0x2770, 0x2772, 0x2774, 0x27C5, 0x27E6, 0x27E8, 0x27EA, 0x27EC,
    0x27EE, 0x2983, 0x2985, 0x2987, 0x2989, 0x298B, 0x298D, 0x298F,
    0x2991, 0x2993, 0x2995, 0x2997, 0x29D8, 0x29DA, 0x29FC, 0x2E22,
    0x2E24, 0x2E26, 0x2E28, 0x3008, 0x300A, 0x300C, 0x300E, 0x3010,
    0x3014, 0x3016, 0x3018, 0x301A, 0xFE59, 0xFE5B, 0xFE5D, 0xFF08,
    0xFF3B, 0xFF5B, 0xFF5F, 0xFF62,
]);

// The closing brackets and punctuation that may not begin a line: the closing halves of the brackets above, and the
// punctuation that ends a sentence or a word in the scripts the engine supports.
const CLOSING_PUNCTUATION = new Set<number>([
    0x0021, 0x0025, 0x0027, 0x0029, 0x002C, 0x002E, 0x003A, 0x003B,
    0x003E, 0x003F, 0x005D, 0x007D, 0x00BB, 0x060C, 0x061B, 0x061F,
    0x06D4, 0x0964, 0x0965, 0x0F3B, 0x0F3D, 0x169C, 0x2019, 0x201D,
    0x203A, 0x2046, 0x207E, 0x208E, 0x2309, 0x230B, 0x232A, 0x2769,
    0x276B, 0x276D, 0x276F, 0x2771, 0x2773, 0x2775, 0x27C6, 0x27E7,
    0x27E9, 0x27EB, 0x27ED, 0x27EF, 0x2984, 0x2986, 0x2988, 0x298A,
    0x298C, 0x298E, 0x2990, 0x2992, 0x2994, 0x2996, 0x2998, 0x29D9,
    0x29DB, 0x29FD, 0x2E23, 0x2E25, 0x2E27, 0x2E29, 0x3001, 0x3002,
    0x3009, 0x300B, 0x300D, 0x300F, 0x3011, 0x3015, 0x3017, 0x3019,
    0x301B, 0xFE5A, 0xFE5C, 0xFE5E, 0xFF01, 0xFF09, 0xFF0C, 0xFF1A,
    0xFF1B, 0xFF1F, 0xFF3D, 0xFF5D, 0xFF60, 0xFF63,
]);

const CHAR_SET = '[a-zA-Z0-9ÄÖÜäöüßéèçàùêâîôûаíìÍÌïÁÀáàÉÈÒÓòóŐőÙÚŰúűñÑæÆœŒÃÂãÔõěščřžýáíéóúůťďňĚŠČŘŽÁÍÉÓÚŤżźśóńłęćąŻŹŚÓŃŁĘĆĄ-яА-ЯЁёáàảạãăắằẳẵặâấầẩẫậéèẻẽẹêếềểễệiíìỉĩịóòỏõọôốồổỗộơớờởỡợúùủũụưứừửữựýỳỷỹỵđÁÀẢẠÃĂẮẰẲẴẶÂẤẦẨẪẬÉÈẺẼẸÊẾỀỂỄỆIÍÌỈĨỊÓÒỎÕỌÔỐỒỔỖỘƠỚỜỞỠỢÚÙỦŨỤƯỨỪỬỮỰÝỲỶỸỴĐ]';
const LAST_ENGLISH_REG = new RegExp(`${CHAR_SET}+$`);
const FIRST_ENGLISH_REG = new RegExp(`^${CHAR_SET}`);

const WRAP_INSPECTION = true;
// The unicode standard will never assign a character from code point 0xD800 to 0xDFFF
// high surrogate (0xD800-0xDBFF) and low surrogate(0xDC00-0xDFFF) combines to a character on the Supplementary Multilingual Plane
// reference: https://en.wikipedia.org/wiki/UTF-16
const highSurrogateRex = /[\uD800-\uDBFF]/;
const lowSurrogateRex = /[\uDC00-\uDFFF]/;
/**
 * @deprecated since v3.7.2, this is an engine private interface that will be removed in the future.
 */
export function isUnicodeCJK (ch: string): boolean {
    const __CHINESE_REG = /^[\u4E00-\u9FFF\u3400-\u4DFF]+$/;
    const __JAPANESE_REG = /[\u3000-\u303F]|[\u3040-\u309F]|[\u30A0-\u30FF]|[\uFF00-\uFFEF]|[\u4E00-\u9FAF]|[\u2605-\u2606]|[\u2190-\u2195]|\u203B/g;
    const __KOREAN_REG = /^[\u1100-\u11FF]|[\u3130-\u318F]|[\uA960-\uA97F]|[\uAC00-\uD7AF]|[\uD7B0-\uD7FF]+$/;
    return __CHINESE_REG.test(ch) || __JAPANESE_REG.test(ch) || __KOREAN_REG.test(ch);
}

/**
 * @deprecated since v3.7.2, this is an engine private interface that will be removed in the future.
 */
// Checking whether the character is a whitespace
export function isUnicodeSpace (ch: string): boolean {
    const chCode = ch.charCodeAt(0);
    return ((chCode >= 9 && chCode <= 13)
    || chCode === 32
    || chCode === 133
    || chCode === 160
    || chCode === 5760
    || (chCode >= 8192 && chCode <= 8202)
    || chCode === 8232
    || chCode === 8233
    || chCode === 8239
    || chCode === 8287
    || chCode === 12288);
}
/**
 * @deprecated since v3.7.2, this is an engine private interface that will be removed in the future.
 */
export function safeMeasureText (ctx: CanvasRenderingContext2D, string: string, desc?: string): number {
    const font = desc || ctx.font;
    const key = `${font}\uD83C\uDFAE${string}`;
    const cache = measureCache.get(key);
    if (cache !== null) {
        return cache;
    }

    const metric = ctx.measureText(string);
    const width = metric && metric.width || 0;
    measureCache.put(key, width);

    return width;
}

// The native canvas behind the context of a native platform, which the adapter of the platform keeps in `_nativeObj`.
// A canvas that takes a direction has it as a property that is only written, and tells the direction in effect when it is
// asked; the canvas of a platform that has no direction has neither. The context of a browser has no native canvas.
interface INativeCanvas {
    direction?: string;
    getTextDirection?: () => string;
}

function nativeCanvasOf (context: CanvasRenderingContext2D): INativeCanvas | undefined {
    return (context as unknown as { _nativeObj?: INativeCanvas })._nativeObj;
}

// Sets the direction the lines of a text read in on the context of a canvas.
// A context that has the `direction` property itself, as the context of a browser does, is set it. The context of a
// native platform is an object of the adapter around a native canvas, which is told the direction directly: the adapter
// does not hand it over before a text is measured, if it hands it over at all.
export function setContextDirection (context: CanvasRenderingContext2D, direction: 'ltr' | 'rtl'): void {
    context.direction = direction;

    const nativeCanvas = nativeCanvasOf(context);
    if (nativeCanvas && typeof nativeCanvas.getTextDirection === 'function') {
        nativeCanvas.direction = direction;
    }
}

// Whether a canvas context lays a text out in the direction that `setContextDirection` set on it.
// The context of a browser has the property on its prototype. A native canvas is asked for the direction in effect: the
// canvas of a platform that takes no direction keeps the one it takes by itself and answers 'inherit'.
export function contextTakesDirection (context: CanvasRenderingContext2D): boolean {
    const nativeCanvas = nativeCanvasOf(context);
    if (nativeCanvas && typeof nativeCanvas.getTextDirection === 'function') {
        return nativeCanvas.getTextDirection() === context.direction;
    }

    try {
        for (let prototype = Object.getPrototypeOf(context); prototype !== null; prototype = Object.getPrototypeOf(prototype)) {
            if (Object.prototype.hasOwnProperty.call(prototype, 'direction')) {
                return true;
            }
        }
    } catch (e) {
        // a context that cannot be looked at is left alone
        return true;
    }

    return false;
}

const ZERO_WIDTH_JOINER = 0x200d;
const WORD_JOINER = 0x2060;

function isHighSurrogate (code: number): boolean {
    return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate (code: number): boolean {
    return code >= 0xdc00 && code <= 0xdfff;
}

// The index after the symbol that starts at `start`: a character of the basic multilingual plane, a character of the
// supplementary planes, or a sequence of characters of the supplementary planes joined by zero width joiners. A
// zero width joiner after a character of the basic plane is a symbol of its own, so that the layout of the letters
// around it sees it, as the letters of Arabic do.
function getSymbolEndAt (str: string, start: number): number {
    let end = start + 1;
    if (isHighSurrogate(str.charCodeAt(start)) && isLowSurrogate(str.charCodeAt(start + 1))) {
        end = start + 2;
        while (str.charCodeAt(end) === ZERO_WIDTH_JOINER) {
            end++;
            if (isHighSurrogate(str.charCodeAt(end)) && isLowSurrogate(str.charCodeAt(end + 1))) {
                end += 2;
            }
        }
    }

    return end;
}

export function getSymbolLength (str: string): number {
    let count = 0;
    for (let start = 0; start < str.length;) {
        start = getSymbolEndAt(str, start);
        count++;
    }

    return count;
}

export function getSymbolAt (str: string, index: number): string  {
    let count = 0;
    for (let start = 0; start < str.length;) {
        const end = getSymbolEndAt(str, start);
        if (count === index) {
            return str.slice(start, end);
        }
        count++;
        start = end;
    }

    return '';
}

export function getSymbolCodeAt (str: string, index: number): string  {
    const char = getSymbolAt(str, index);
    if (char.length === 1) {
        return `${char.charCodeAt(0)}`;
    }
    let charCodes: string = '';
    for (let j = 0; j < char.length; j++) {
        charCodes += `${char.charCodeAt(j)}`;
    }
    return `${charCodes}`;
}

function getSymbolStartIndex (targetString: string, index: number): number {
    if (index < 0) {
        return index;
    }
    if (index >= targetString.length) {
        return targetString.length;
    }

    for (let start = 0; start < targetString.length;) {
        const end = getSymbolEndAt(targetString, start);
        if (index < end) {
            return start;
        }
        start = end;
    }

    return targetString.length;
}

function getSymbolEndIndex (targetString: string, index: number): number {
    if (index < 0) {
        return index;
    }
    if (index >= targetString.length) {
        return index;
    }

    for (let start = 0; start < targetString.length;) {
        const end = getSymbolEndAt(targetString, start);
        if (index < end) {
            return end - 1;
        }
        start = end;
    }

    return targetString.length - 1;
}

// in case truncate a character on the Supplementary Multilingual Plane
// test case: a = '😉🚗'
// _safeSubstring(a, 1) === '🚗'
// _safeSubstring(a, 0, 1) === '😉'
// _safeSubstring(a, 0, 2) === '😉'
// _safeSubstring(a, 0, 3) === '😉🚗'
// _safeSubstring(a, 0, 4) === '😉🚗'
// _safeSubstring(a, 0, 1) === _safeSubstring(a, 0, 2) === '😉'
// _safeSubstring(a, 2, 3) === _safeSubstring(a, 2, 4) === '🚗'
function _safeSubstring (targetString: string, startIndex: number, endIndex?: number): string {
    let newStartIndex = getSymbolStartIndex(targetString, startIndex);
    if (newStartIndex < startIndex) {
        newStartIndex = getSymbolEndIndex(targetString, startIndex) + 1;
    }
    let newEndIndex = endIndex;

    if (endIndex !== undefined) {
        endIndex = Math.max(0, endIndex - 1);
        newEndIndex = getSymbolEndIndex(targetString, endIndex);
        const newStartEndIndex = getSymbolStartIndex(targetString, endIndex);
        if (newStartEndIndex < newStartIndex || (newStartEndIndex === newStartIndex && startIndex > newStartIndex)) {
            newEndIndex = newStartIndex;
        } else {
            newEndIndex += 1;
        }
    }
    return targetString.substring(newStartIndex, newEndIndex);
}

/**
* @engineInternal
*/
export function isEnglishWordPartAtFirst (stringToken: string): boolean {
    return FIRST_ENGLISH_REG.test(stringToken);
}
/**
* @engineInternal
*/
export function isEnglishWordPartAtLast (stringToken: string): boolean {
    return LAST_ENGLISH_REG.test(stringToken);
}
/**
* @engineInternal
*/
export function getEnglishWordPartAtFirst (stringToken: string): RegExpExecArray | null {
    const result = FIRST_ENGLISH_REG.exec(stringToken);
    return result;
}
/**
* @engineInternal
*/
export function getEnglishWordPartAtLast (stringToken: string): RegExpExecArray | null {
    const result = LAST_ENGLISH_REG.exec(stringToken);
    return result;
}
// The start index of the last character of the string, or -1 when the string is empty.
function getLastCharStart (text: string): number {
    const last = text.length - 1;
    if (last > 0 && text.charCodeAt(last) >= 0xDC00 && text.charCodeAt(last) <= 0xDFFF
        && text.charCodeAt(last - 1) >= 0xD800 && text.charCodeAt(last - 1) <= 0xDBFF) {
        return last - 1;
    }

    return last;
}

// Whether a character is a part of a word for line breaking. U+2060 WORD JOINER joins the characters on both its
// sides so that no line breaks between them, and is treated as a word character for that reason.
function isLineBreakWordChar (codePoint: number): boolean {
    return isWordChar(codePoint) || codePoint === WORD_JOINER;
}

// The length of the word at the end of the string, or 0 when the string does not end with a word character.
// A word is a run of letters, digits and combining marks; whitespace, punctuation and symbols end it.
function getTrailingWordLength (text: string): number {
    let start = getLastCharStart(text);
    if (start < 0 || !isLineBreakWordChar(getCodePointAt(text, start))) {
        return 0;
    }

    let index = start;
    while (index > 0) {
        start = index - 1;
        if (start > 0 && text.charCodeAt(start) >= 0xDC00 && text.charCodeAt(start) <= 0xDFFF
            && text.charCodeAt(start - 1) >= 0xD800 && text.charCodeAt(start - 1) <= 0xDBFF) {
            start--;
        }
        if (!isLineBreakWordChar(getCodePointAt(text, start))) {
            break;
        }
        index = start;
    }

    return text.length - index;
}

// The length of the unit at the end of the string: the last word, or the last character when it is not part of a
// word. 0 when the string is empty or ends with whitespace.
function getTrailingUnitLength (text: string): number {
    const word = getTrailingWordLength(text);
    if (word > 0) {
        return word;
    }

    const start = getLastCharStart(text);

    return start < 0 || isUnicodeSpace(text[start]) ? 0 : text.length - start;
}

// The length of the next unit of a line at the start of the string, past any leading whitespace: a word, an opening
// bracket with the word after it, or a single character of a script whose lines may break between any two
// characters or that is not part of a word.
function getLeadingUnitLength (text: string): number {
    let start = 0;
    while (start < text.length && isUnicodeSpace(text[start])) {
        start++;
    }
    if (start >= text.length) {
        return 1;
    }

    let end = start;
    const first = getCodePointAt(text, start);
    if (OPENING_PUNCTUATION.has(first)) {
        // no line may break after opening punctuation: the bracket and what it opens stay together
        while (end < text.length && OPENING_PUNCTUATION.has(getCodePointAt(text, end))) {
            const codePoint = getCodePointAt(text, end);
            end += codePoint > 0xFFFF ? 2 : 1;
        }
    } else if (CLOSING_PUNCTUATION.has(first)) {
        // a closing bracket or punctuation goes with the text before it, which a line is only given up when the
        // unit has to be split for its width
        while (end < text.length && CLOSING_PUNCTUATION.has(getCodePointAt(text, end))) {
            const codePoint = getCodePointAt(text, end);
            end += codePoint > 0xFFFF ? 2 : 1;
        }

        return end - start;
    }

    // The words after the opening punctuation, or the word the unit starts with, and then the punctuation that
    // closes it.
    while (end < text.length && isLineBreakWordChar(getCodePointAt(text, end))) {
        const codePoint = getCodePointAt(text, end);
        end += codePoint > 0xFFFF ? 2 : 1;
    }
    while (end < text.length && CLOSING_PUNCTUATION.has(getCodePointAt(text, end))) {
        const codePoint = getCodePointAt(text, end);
        end += codePoint > 0xFFFF ? 2 : 1;
    }

    return end > start ? end - start : 1;
}

// Whether the text starts with closing punctuation, past any leading whitespace.
function startsWithClosingPunctuation (text: string): boolean {
    let start = 0;
    while (start < text.length && isUnicodeSpace(text[start])) {
        start++;
    }
    if (start >= text.length) {
        return false;
    }

    return CLOSING_PUNCTUATION.has(getCodePointAt(text, start));
}

// The start of the opening punctuation that ends the text, spaces at the end left out, or -1 when it does not end
// with one.
function getTrailingOpeningStart (text: string): number {
    let end = text.length;
    while (end > 0 && isUnicodeSpace(text[end - 1])) {
        end--;
    }
    if (end === 0) {
        return -1;
    }

    const start = getSymbolStartIndex(text, end - 1);

    return OPENING_PUNCTUATION.has(getCodePointAt(text, start)) ? start : -1;
}

// Whether the text ends with opening punctuation and holds nothing else but whitespace before it.
function endsWithOpeningOnly (text: string): boolean {
    const start = getTrailingOpeningStart(text);

    return start >= 0 && text.slice(0, start).trim().length === 0;
}

// Whether the string starts with a word character.
function startsWithWordChar (text: string): boolean {
    return text.length > 0 && isLineBreakWordChar(getCodePointAt(text, 0));
}

// The advance of a joined prefix can change when the suffix is removed.
// Keep combining marks on the base and check the actual shaped prefix at a forced break.
function fitJoinedPrefix (text: string, end: number, maxWidth: number, measure: (text: string) => number): number {
    while (end < text.length && getBidiClass(getCodePointAt(text, end)) === 'NSM') {
        end = getSymbolEndAt(text, end);
    }
    while (end > 0 && measure(text.slice(0, end)) > maxWidth) {
        let previous = getSymbolStartIndex(text, end - 1);
        while (previous > 0 && getBidiClass(getCodePointAt(text, previous)) === 'NSM') {
            previous = getSymbolStartIndex(text, previous - 1);
        }
        if (!previous) {
            break;
        }
        end = previous;
    }
    return end;
}

/**
 * @deprecated since v3.7.2, this is an engine private interface that will be removed in the future.
 */
export function fragmentText (stringToken: string, allWidth: number, maxWidth: number, measureText: (string: string) => number): string[] {
    // check the first character
    const wrappedWords: string[] = [];
    // fast return if strArr is empty
    if (stringToken.length === 0 || maxWidth < 0) {
        wrappedWords.push('');
        return wrappedWords;
    }

    let text = stringToken;
    while (allWidth > maxWidth && text.length > 1) {
        let fuzzyLen = text.length * (maxWidth / allWidth) | 0;
        let tmpText = _safeSubstring(text, fuzzyLen);
        let width = allWidth - measureText(tmpText);
        let sLine = tmpText;
        let pushNum = 0;

        let checkWhile = 0;
        const checkCount = 100;

        // Exceeded the size
        while (width > maxWidth && checkWhile++ < checkCount) {
            fuzzyLen *= maxWidth / width;
            fuzzyLen |= 0;
            tmpText = _safeSubstring(text, fuzzyLen);
            width = allWidth - measureText(tmpText);
        }

        checkWhile = 0;

        // Find the truncation point
        // if the 'tempText' which is truncated from the next line content equals to '',
        // we should break this loop because there is no available character in the next line.
        while (tmpText && width <= maxWidth && checkWhile++ < checkCount) {
            pushNum = getLeadingUnitLength(tmpText);
            sLine = tmpText;

            fuzzyLen += pushNum;
            tmpText = _safeSubstring(text, fuzzyLen);
            width = allWidth - measureText(tmpText);
        }

        fuzzyLen -= pushNum;
        // in case maxWidth cannot contain any characters, need at least one character per line
        if (fuzzyLen === 0) {
            fuzzyLen = 1;
            sLine = _safeSubstring(text, 1);
        } else if (fuzzyLen === 1 && text[0] >= '\uD800' && text[0] <= '\uDBFF') {
            // highSurrogateRex
            fuzzyLen = 2;
            sLine = _safeSubstring(text, 2);
        }

        let sText = _safeSubstring(text, 0, fuzzyLen);

        // Symbols cannot be the first character in a new line.
        // In condition that a symbol appears at the beginning of the new line, we will move the last word of this line to the new line.
        // If there is only one word in this line, we will keep the first character of this word and move the rest of characters to the new line.
        if (WRAP_INSPECTION) {
            if (startsWithClosingPunctuation(sLine || tmpText)) {
                const lastUnit = getTrailingUnitLength(sText);
                const unitStart = sText.length - lastUnit;
                // Moving the last unit away must not leave a line that is only an opening bracket and whitespace.
                const leavesOpening = lastUnit > 0 && endsWithOpeningOnly(sText.slice(0, unitStart));
                if (!leavesOpening) {
                    fuzzyLen -= lastUnit;
                    if (fuzzyLen === 0) { fuzzyLen = 1; }

                    sLine = _safeSubstring(text, fuzzyLen);
                    sText = _safeSubstring(text, 0, fuzzyLen);
                }
            }
        }

        // To judge whether a word is truncated
        // If the next line starts with a word and this line ends with a word, the two halves belong to one word that
        // is truncated into two lines. The last word of this line will be moved to the next line.
        if (startsWithWordChar(sLine)) {
            const lastWord = getTrailingWordLength(sText);
            const wordStart = sText.length - lastWord;
            // Moving the word away must not leave a line that is only an opening bracket and whitespace.
            const opensNextWord = lastWord > 0 && endsWithOpeningOnly(sText.slice(0, wordStart));
            // At least one character has to stay on this line: moving the only word after the leading whitespace
            // would leave the line empty and make the loop start over with the same text.
            if (lastWord > 0 && lastWord < sText.length && fuzzyLen > lastWord && !opensNextWord) {
                fuzzyLen -= lastWord;
                sLine = _safeSubstring(text, fuzzyLen);
                sText = _safeSubstring(text, 0, fuzzyLen);
            }
        }

        // No line may end with opening punctuation, even when the break above only kept the bracket with its space:
        // move the bracket to the next line. A line that holds nothing but the bracket keeps it, as no break can
        // avoid it.
        const openingStart = getTrailingOpeningStart(sText);
        if (openingStart > 0 && sText.slice(0, openingStart).trim().length > 0) {
            fuzzyLen = openingStart;
            sLine = _safeSubstring(text, fuzzyLen);
            sText = _safeSubstring(text, 0, fuzzyLen);
        }

        // A correction above may have taken the whole line away; a line still has to move forward by a symbol.
        if (fuzzyLen <= 0 || sLine.length >= text.length) {
            sText = _safeSubstring(text, 0, 1);
            sLine = _safeSubstring(text, 1);
        }

        if (sText.length < text.length
            && (isContextualWordChar(getCodePointAt(sText, getLastCharStart(sText)))
                || getBidiClass(getCodePointAt(text, sText.length)) === 'NSM')) {
            const end = fitJoinedPrefix(text, sText.length, maxWidth, measureText);
            sText = text.slice(0, end);
            sLine = text.slice(end);
            tmpText = sLine;
        }

        // The first line keeps the spaces it starts with, as the text is written; the ones at its end take no
        // room, as in the lines after it
        if (wrappedWords.length === 0) {
            wrappedWords.push(sText.replace(/\s+$/, ''));
        } else {
            sText = sText.trim();
            if (sText.length > 0) {
                wrappedWords.push(sText);
            }
        }
        text = sLine || tmpText;
        allWidth = measureText(text);
    }

    if (wrappedWords.length === 0) {
        wrappedWords.push(text);
    } else {
        text = text.trim();
        if (text.length > 0) {
            wrappedWords.push(text);
        }
    }
    return wrappedWords;
}
