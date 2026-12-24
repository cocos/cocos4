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

import { USE_RTL_RICH_TEXT } from 'internal:constants';
import { LABEL_ALPHABET, LABEL_CLASSES, RICH_ALPHABET, RICH_CLASSES } from './tables';

const alphabet = USE_RTL_RICH_TEXT ? RICH_ALPHABET : LABEL_ALPHABET;
const packed = USE_RTL_RICH_TEXT ? RICH_CLASSES : LABEL_CLASSES;
// Entries encode successive ranges as base-28 varints. Decode once, on demand.
const ends: number[] = [];
export function kind (n: number): string {
    if (!ends.length) {
        let value = 0;
        let factor = 1;
        let end = 0;
        for (let i = 0; i < packed.length; ++i) {
            const v = packed.charCodeAt(i) - 35;
            value += v % 28 * factor;
            if (v >= 28) factor *= 28;
            else {
                end += Math.floor(value / alphabet.length) + 1;
                ends.push(end * 16 + value % alphabet.length);
                value = 0;
                factor = 1;
            }
        }
    }
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((ends[mid] >>> 4) <= n) lo = mid + 1;
        else hi = mid;
    }
    return alphabet[ends[lo] & 15];
}

export function getFirstStrongDirection (s: string | string[], start = 0): 'rtl' | 'ltr' | '' {
    let depth = 0;
    for (let i = start; i < s.length;) {
        const n = typeof s === 'string' ? s.codePointAt(i)! : s[i].codePointAt(0)!;
        i += typeof s === 'string' && n > 0xffff ? 2 : 1;
        if (n >= 0x2066 && n <= 0x2068) ++depth;
        else if (n === 0x2069) {
            if (!depth && start) break;
            if (depth) --depth;
        } else if (!depth) {
            const side = kind(n);
            if (side === 'L') return 'ltr';
            if (side === 'R' || side === 'A') return 'rtl';
        }
    }
    return '';
}

interface Segmenter { segment (s: string): Iterable<{ segment: string }> }
let graphemes: Segmenter | null | undefined;
export function clusters (s: string): string[] {
    // Only fast-path ranges with one grapheme per code unit. Marks, joiners
    // and surrogate pairs must go through the full segmenter.
    if (!/[^\x20-\x7e\u05d0-\u05ea\u0620-\u064a\u0660-\u066c\u06f0-\u06f9\u2010-\u2015]/.test(s)) return s.split('');
    if (graphemes === undefined) {
        const Ctor = typeof Intl !== 'undefined' && (Intl as unknown as { Segmenter?: new (
            locale?: string, options?: {granularity: string}) => Segmenter }).Segmenter;
        graphemes = Ctor ? new Ctor(undefined, { granularity: 'grapheme' }) : null;
    }
    if (graphemes) return Array.from(graphemes.segment(s), (part) => part.segment);
    const result: string[] = [];
    let join = false;
    let unpaired = false;
    for (const ch of Array.from(s)) {
        const cp = ch.codePointAt(0)!;
        // GB12/GB13: group consecutive regional indicators in pairs, even
        // when two flags are adjacent or the last indicator stands alone.
        const regional = cp >= 0x1f1e6 && cp <= 0x1f1ff;
        if (result.length && (join || (regional && unpaired) || cp === 0x200d || kind(cp) === 'M'
            || (cp >= 0x1f3fb && cp <= 0x1f3ff))) result[result.length - 1] += ch;
        else result.push(ch);
        unpaired = regional && !unpaired;
        join = cp === 0x200d;
    }
    return result;
}

// Convert grapheme indices to UTF-16 offsets for wrapping and rich style runs.
export function clusterOffsets (units: string[]): number[] {
    const offsets = [0];
    for (let i = 0; i < units.length; ++i) offsets.push(offsets[i] + units[i].length);
    return offsets;
}

export type Context = CanvasRenderingContext2D;
type Direction = 'ltr' | 'rtl';

function unchanged (text: string): string { return text; }

// Select once per direction, before measuring. A resize can reset the context,
// so the caller selects again before painting. Never cache state on a pooled canvas.
export function selectDirection (ctx: Context, rtl: boolean): (text: string) => string {
    const dir: Direction = rtl ? 'rtl' : 'ltr';
    const native = (ctx as Context & { _nativeObj?: { direction: Direction; getTextDirection?(): string } })._nativeObj;
    const supported = 'direction' in ctx;
    if (supported) ctx.direction = dir;
    if (native?.getTextDirection) {
        native.direction = dir;
        if (native.getTextDirection() === dir) return unchanged;
    } else if (supported && !native && ctx.direction === dir) return unchanged;
    return (text) => {
        if (!text || (getFirstStrongDirection(text) === 'rtl') === rtl) return text;
        return (rtl ? '\u200f' : '\u200e') + text;
    };
}

// The shared TTF width cache has no direction in its key. Measure on the
// current context so SHRINK trials also see each newly selected font size.
export function createRTLMeasure (ctx: Context): (text: string) => number {
    const format = selectDirection(ctx, true);
    return (text) => ctx.measureText(format(text)).width;
}

// The native CSS parser recognizes #rgb and #rrggbb, but requires rgba() for alpha.
export function paintColor (color: string): string {
    if (color.length !== 9 || color[0] !== '#') return color;
    const n = parseInt(color.slice(1), 16);
    return `rgba(${n >>> 24},${(n >>> 16) & 255},${(n >>> 8) & 255},${(n & 255) / 255})`;
}

/** A pooled context may next be used by a non-RTL label or a CHAR glyph. */
export function resetDirection (context: Context): void {
    if ('direction' in context) context.direction = 'inherit';
    const native = (context as Context & { _nativeObj?: { direction: string } })._nativeObj;
    if (native) native.direction = 'inherit';
}
