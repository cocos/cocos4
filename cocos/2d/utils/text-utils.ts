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
import { FIRST_ENGLISH_REG, LAST_ENGLISH_REG } from './text-word-regex';
import { RTL_ENABLED } from './text-direction';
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

// Both punctuation sets contain only BMP characters, so each match consumes one UTF-16 code unit.
// The opening brackets and quotes of the scripts the engine supports: a line must not break after one of them.
// The table is kept here, rather than read from `text-characters`, because line breaking must not change when the
// rtl-text feature is left out of a build.
let _openingPunctuation: Set<string> | null = null;
function getOpeningPunctuation (): Set<string> {
    let punctuation = _openingPunctuation;
    if (punctuation === null) {
        punctuation = new Set('([{«¡¿༺༼᚛‘‚“„‹⁅⁽₍⌈⌊〈❨❪❬❮❰❲❴⟅⟦⟨⟪⟬⟮⦃⦅⦇⦉⦋⦍⦏⦑⦓⦕⦗⧘⧚⧼⸢⸤⸦⸨〈《「『【〔〖〘〚﹙﹛﹝（［｛｟｢');
        _openingPunctuation = punctuation;
    }
    return punctuation;
}

// The closing brackets and punctuation that may not begin a line: the closing halves of the brackets above, and the
// punctuation that ends a sentence or a word in the scripts the engine supports.
let _closingPunctuation: Set<string> | null = null;
function getClosingPunctuation (): Set<string> {
    let punctuation = _closingPunctuation;
    if (punctuation === null) {
        punctuation = new Set('!%\'),.:;>?]}»،؛؟۔।॥༻༽᚜’”›⁆⁾₎⌉⌋〉❩❫❭❯❱❳❵⟆⟧⟩⟫⟭⟯⦄⦆⦈⦊⦌⦎⦐⦒⦔⦖⦘⧙⧛⧽⸣⸥⸧⸩、。〉》」』】〕〗〙〛﹚﹜﹞！），：；？］｝｠｣');
        _closingPunctuation = punctuation;
    }
    return punctuation;
}

// The closing punctuation of each opening punctuation, in the order of OPENING_PUNCTUATION. The brackets mirror
// each other, the quotes and inverted punctuation close with the ordinary punctuation of their script.
const OPENING_PUNCTUATION_CLOSINGS = ')]}»!?༻༽᚜’’””›⁆⁾₎⌉⌋〉❩❫❭❯❱❳❵⟆⟧⟩⟫⟭⟯⦄⦆⦈⦊⦌⦎⦐⦒⦔⦖⦘⧙⧛⧽⸣⸥⸧⸩〉》」』】〕〗〙〛﹚﹜﹞）］｝｠｣';
let _openingPunctuationClosing: Map<string, string> | null = null;
function getOpeningPunctuationClosing (): Map<string, string> {
    let closing = _openingPunctuationClosing;
    if (closing === null) {
        closing = new Map<string, string>();
        let index = 0;
        for (const opening of getOpeningPunctuation()) {
            closing.set(opening, OPENING_PUNCTUATION_CLOSINGS[index++]);
        }
        _openingPunctuationClosing = closing;
    }
    return closing;
}

// The word and punctuation classes of the line breaker before the rtl-text work. Ordinary text keeps its line
// breaks by going through that line breaker; only text that needs the right-to-left rules goes through the one
// below.
const LEGACY_WORD_REG = /([a-zA-Z0-9ÄÖÜäöüßéèçàùêâîôûа-яА-ЯЁё]+|\S)/;
// eslint-disable-next-line no-useless-escape
const LEGACY_SYMBOL_REG = /^[!,.:;'}\]%\?>、‘“》？。，！]/;
const LEGACY_LAST_WORD_REG = new RegExp(`(${FIRST_ENGLISH_REG.source.slice(1)}+|\\S)$`);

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
    // The same text can have different kerning in opposite paragraph directions.
    const key = `${RTL_ENABLED ? ctx.direction : ''}${font}\uD83C\uDFAE${string}`;
    const cache = measureCache.get(key);
    if (cache !== null) {
        return cache;
    }

    const metric = ctx.measureText(string);
    const width = metric && metric.width || 0;
    measureCache.put(key, width);

    return width;
}

const ZERO_WIDTH_JOINER = 0x200d;
const WORD_JOINER = 0x2060;
// U+FF10 FULLWIDTH DIGIT ZERO and U+FF19 FULLWIDTH DIGIT NINE.
const FULLWIDTH_DIGIT_ZERO = 0xFF10;
const FULLWIDTH_DIGIT_NINE = 0xFF19;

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
function getLastCharStart (text: string, end = text.length): number {
    const last = end - 1;
    if (last > 0 && isLowSurrogate(text.charCodeAt(last)) && isHighSurrogate(text.charCodeAt(last - 1))) {
        return last - 1;
    }

    return last;
}

// Whether a character is a part of a word for line breaking. U+2060 WORD JOINER joins the characters on both its
// sides so that no line breaks between them, and is treated as a word character for that reason.
function isLineBreakWordChar (text: string, index: number): boolean {
    // Fullwidth digits form numbers even though their Unicode block normally allows breaks anywhere.
    const code = text.charCodeAt(index);
    return code === WORD_JOINER || (code >= FULLWIDTH_DIGIT_ZERO && code <= FULLWIDTH_DIGIT_NINE)
        || (RTL_ENABLED ? isWordChar(getCodePointAt(text, index)) : FIRST_ENGLISH_REG.test(text[index]));
}

// Whether a text holds a character that reads right to left, a number in an Arabic script, the extended Persian
// digits (whose bidi class is EN, not AN), a control that sets the direction of the text, or a word joiner, whose
// no-break rule only the new line breaker applies. Ordinary text that holds none of them keeps the line breaks and
// the line-end spaces it had before the rtl-text work.
function hasRtlText (text: string): boolean {
    if (!RTL_ENABLED) {
        return false;
    }
    for (let i = 0; i < text.length;) {
        const codePoint = getCodePointAt(text, i);
        i += codePoint > 0xFFFF ? 2 : 1;
        const charClass = getBidiClass(codePoint);
        if (charClass === 'R' || charClass === 'AL' || charClass === 'AN'
            || (codePoint >= 0x06F0 && codePoint <= 0x06F9) || codePoint === WORD_JOINER
            || (codePoint >= 0x202A && codePoint <= 0x202E) || (codePoint >= 0x2066 && codePoint <= 0x2069)) {
            return true;
        }
    }

    return false;
}

function getTrailingWordLength (text: string): number {
    let end = text.length;
    while (end > 0) {
        const start = RTL_ENABLED ? getLastCharStart(text, end) : end - 1;
        if (!isLineBreakWordChar(text, start)) {
            break;
        }
        end = start;
    }
    return text.length - end;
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
    const openingPunctuation = getOpeningPunctuation();
    const closingPunctuation = getClosingPunctuation();
    let start = 0;
    while (start < text.length && isUnicodeSpace(text[start])) {
        start++;
    }
    if (start >= text.length) {
        return 1;
    }

    let end = start;
    const first = text[start];
    if (openingPunctuation.has(first)) {
        // no line may break after opening punctuation: the bracket and what it opens stay together
        while (end < text.length && openingPunctuation.has(text[end])) {
            end++;
        }
    } else if (closingPunctuation.has(first)) {
        // a closing bracket or punctuation goes with the text before it, which a line is only given up when the
        // unit has to be split for its width
        while (end < text.length && closingPunctuation.has(text[end])) {
            end++;
        }

        return end - start;
    }

    // The words after the opening punctuation, or the word the unit starts with, and then the punctuation that
    // closes it.
    while (end < text.length && isLineBreakWordChar(text, end)) {
        end += RTL_ENABLED && getCodePointAt(text, end) > 0xFFFF ? 2 : 1;
    }
    while (end < text.length && closingPunctuation.has(text[end])) {
        end++;
    }

    return end > start ? end - start : 1;
}

// Whether the text starts with closing punctuation, past any leading whitespace.
function startsWithClosingPunctuation (text: string): boolean {
    const closingPunctuation = getClosingPunctuation();
    let start = 0;
    while (start < text.length && isUnicodeSpace(text[start])) {
        start++;
    }
    if (start >= text.length) {
        return false;
    }

    return closingPunctuation.has(text[start]);
}

// The start of the opening punctuation that ends the text, spaces at the end left out, or -1 when it does not end
// with one.
function getTrailingOpeningStart (text: string): number {
    const openingPunctuation = getOpeningPunctuation();
    let end = text.length;
    while (end > 0 && isUnicodeSpace(text[end - 1])) {
        end--;
    }
    if (end === 0) {
        return -1;
    }

    const start = getSymbolStartIndex(text, end - 1);

    return openingPunctuation.has(text[start]) ? start : -1;
}

// The length of the group an opening punctuation opens: the opening punctuation, what follows it, and the closing
// punctuation that ends it. Unlike the unit line breaking uses, this includes characters a line may break between,
// such as CJK and spaces, and it pairs the brackets, so that a comma, a period or a sentence mark inside the group
// does not end it early. A nested group closes with its own punctuation.
function getOpeningGroupLength (text: string): number {
    const openingPunctuationClosing = getOpeningPunctuationClosing();
    const closingPunctuation = getClosingPunctuation();
    const stack: string[] = [];
    let end = 0;
    while (end < text.length) {
        const character = text[end];
        const closing = openingPunctuationClosing.get(character);
        if (closing !== undefined) {
            stack.push(closing);
            end++;
            continue;
        }
        if (stack.length === 0) {
            break;
        }
        if (character === stack[stack.length - 1]) {
            stack.pop();
            end++;
            if (stack.length === 0) {
                while (end < text.length && closingPunctuation.has(text[end])
                    && !openingPunctuationClosing.has(text[end])) {
                    end++;
                }
                break;
            }
            continue;
        }
        end++;
    }
    return end;
}

// Whether the text ends with opening punctuation and holds nothing else but whitespace before it.
function endsWithOpeningOnly (text: string): boolean {
    const start = getTrailingOpeningStart(text);

    return start >= 0 && text.slice(0, start).trim().length === 0;
}

// Whether the string starts with a word character.
function startsWithWordChar (text: string): boolean {
    return text.length > 0 && isLineBreakWordChar(text, 0);
}

// A combining mark or variation selector belongs to its base symbol.
function getBaseSymbolStart (text: string, index: number): number {
    let start = getSymbolStartIndex(text, index);
    while (start > 0 && getBidiClass(getCodePointAt(text, start)) === 'NSM') {
        start = getSymbolStartIndex(text, start - 1);
    }
    return start;
}

// A word can itself be joined to a preceding symbol, as in $ + WORD JOINER + 12 + WORD JOINER + 元.
// Recheck the boundary after moving a word. Leave room for a forced break if the word starts the line.
function getJoinedBreak (text: string, end: number, maxWidth: number, measure: (text: string) => number): number {
    if (text.charCodeAt(end - 1) !== WORD_JOINER && text.charCodeAt(end) !== WORD_JOINER) {
        return end;
    }
    // A punctuation adjustment may have cut into the first unit even though it fits before a space.
    const first = /^\s*\S+(?=\s)/.exec(text);
    if (first && first[0].length > end && measure(first[0]) <= maxWidth) {
        return first[0].length;
    }
    let start = end;
    while (start > 0 && (text.charCodeAt(start - 1) === WORD_JOINER || text.charCodeAt(start) === WORD_JOINER)) {
        start = getBaseSymbolStart(text, start - 1);
        if (text.charCodeAt(start) !== WORD_JOINER && isLineBreakWordChar(text, start)) {
            // The word classifier can include a mark whose base is a non-word symbol.
            const wordStart = getBaseSymbolStart(text, start - getTrailingWordLength(text.slice(0, start)));
            if (wordStart > 0 && text.slice(0, wordStart).trim()) {
                start = wordStart;
            }
        }
    }
    return text.slice(0, start).trim() ? start : end;
}

// The advance of a joined prefix can change when the suffix is removed.
// Keep combining marks on the base and check the actual shaped prefix at a forced break.
function fitJoinedPrefix (text: string, end: number, maxWidth: number, measure: (text: string) => number): number {
    while (end < text.length && getBidiClass(getCodePointAt(text, end)) === 'NSM') {
        end = getSymbolEndAt(text, end);
    }
    while (end > 0 && measure(text.slice(0, end)) > maxWidth) {
        const previous = getBaseSymbolStart(text, end - 1);
        if (!previous) {
            break;
        }
        end = previous;
    }
    return end;
}

function fragmentTextRtl (stringToken: string, allWidth: number, maxWidth: number, measureText: (string: string) => number): string[] {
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
                    if (fuzzyLen > lastUnit) {
                        fuzzyLen -= lastUnit;
                    } else {
                        // The whole line is one word: keep all but its last symbol, so that the closing punctuation
                        // does not start the next line.
                        const symbolStart = getSymbolStartIndex(sText, sText.length - 1);
                        fuzzyLen = symbolStart > 0 ? symbolStart : 1;
                    }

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
            // Move the bracket to the next line only when the group it opens fits on a line. A group that has to be
            // split would leave its closing punctuation alone, which the engine did not do before the rtl-text work:
            // keeping the bracket on this line keeps the group together.
            const next = text.slice(openingStart);
            const nextGroup = next.slice(0, getOpeningGroupLength(next));
            if (measureText(nextGroup) <= maxWidth) {
                fuzzyLen = openingStart;
                sLine = _safeSubstring(text, fuzzyLen);
                sText = _safeSubstring(text, 0, fuzzyLen);
            }
        }

        // A correction above may have taken the whole line away; a line still has to move forward by a symbol.
        if (fuzzyLen <= 0 || sLine.length >= text.length) {
            sText = _safeSubstring(text, 0, 1);
            sLine = _safeSubstring(text, 1);
        }

        if (RTL_ENABLED && sText.length < text.length
            && (isContextualWordChar(getCodePointAt(sText, getLastCharStart(sText)))
                || getBidiClass(getCodePointAt(text, sText.length)) === 'NSM')) {
            const end = fitJoinedPrefix(text, sText.length, maxWidth, measureText);
            sText = text.slice(0, end);
            sLine = text.slice(end);
            tmpText = sLine;
        }

        const breakAt = getJoinedBreak(text, sText.length, maxWidth, measureText);
        if (breakAt !== sText.length) {
            sText = text.slice(0, breakAt);
            sLine = text.slice(breakAt);
        }

        // The first line keeps the spaces it starts with, as the text is written; every line takes the spaces at its
        // end out.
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
        // A soft wrap discards surrounding whitespace. Keep the usual word packing unless
        // counting that whitespace would split the first unit or force an extra final line.
        if (allWidth > maxWidth && /^\s/.test(text)) {
            const remaining = text.trim();
            const remainingWidth = measureText(remaining);
            if (remainingWidth <= maxWidth) {
                break;
            }
            const first = /^\s+(\S+)/.exec(text);
            if (first && measureText(first[0]) > maxWidth && measureText(first[1]) <= maxWidth) {
                text = remaining;
                allWidth = remainingWidth;
            }
        }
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

// The line breaker of the engine before the rtl-text work, kept for ordinary text: a text that reads left to right
// must keep the line breaks it had before that work.
function fragmentTextLegacy (stringToken: string, allWidth: number, maxWidth: number, measureText: (string: string) => number): string[] {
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
            const exec = LEGACY_WORD_REG.exec(tmpText);
            pushNum = exec ? exec[0].length : 1;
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
        let result;

        // Symbols cannot be the first character in a new line.
        // In condition that a symbol appears at the beginning of the new line, we will move the last word of this line to the new line.
        // If there is only one word in this line, we will keep the first character of this word and move the rest of characters to the new line.
        if (WRAP_INSPECTION) {
            if (LEGACY_SYMBOL_REG.test(sLine || tmpText)) {
                result = LEGACY_LAST_WORD_REG.exec(sText);
                fuzzyLen -= result ? result[0].length : 0;
                if (fuzzyLen === 0) { fuzzyLen = 1; }

                sLine = _safeSubstring(text, fuzzyLen);
                sText = _safeSubstring(text, 0, fuzzyLen);
            }
        }

        // To judge whether a English words are truncated
        // If it starts with an English word in the next line and it ends with an English word in this line,
        // we consider that a complete word is truncated into two lines. The last word without symbols of this line will be moved to the next line.
        if (FIRST_ENGLISH_REG.test(sLine)) {
            result = LAST_ENGLISH_REG.exec(sText);
            if (result && (sText !== result[0])) {
                fuzzyLen -= result[0].length;
                sLine = _safeSubstring(text, fuzzyLen);
                sText = _safeSubstring(text, 0, fuzzyLen);
            }
        }

        // The first line And do not wrap should not remove the space
        if (wrappedWords.length === 0) {
            wrappedWords.push(sText);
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

/**
 * @deprecated since v3.7.2, this is an engine private interface that will be removed in the future.
 */
export function fragmentText (stringToken: string, allWidth: number, maxWidth: number, measureText: (string: string) => number): string[] {
    if (RTL_ENABLED && hasRtlText(stringToken)) {
        return fragmentTextRtl(stringToken, allWidth, maxWidth, measureText);
    }

    return fragmentTextLegacy(stringToken, allWidth, maxWidth, measureText);
}
