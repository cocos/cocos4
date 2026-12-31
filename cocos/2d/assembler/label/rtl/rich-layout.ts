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

import { Color } from '../../../../core';
import { HtmlTextParser } from '../../../utils/html-text-parser';
import { clusterOffsets, clusters, getFirstStrongDirection, kind } from './text';
import { BRACKET_DELTAS } from './tables';
import type { Line, Measure, Paint, Piece } from './layout';

interface Span extends Paint { start: number; end: number }
let parser: HtmlTextParser | undefined;

// Keep unsupported markup visible. Normalize the RTL shorthand before letting
// RichText handle nested styles, entities and click/param attributes.
function normalize (value: string): string {
    const tags = /<br\s*\/?>|<(color|on|u)\b([^<>]*)>|<\/(color|on|u)>|[<>]/gi;
    const stack: string[] = [];
    return value.replace(tags, (tag, open: string, attrs: string, close: string) => {
        if (open) {
            const name = open.toLowerCase();
            stack.push(name);
            if (name === 'color') attrs = attrs.replace(/^\s*=\s*(["'])(.*?)\1/, '=$2');
            attrs = attrs.replace(/"[^"]*"|'[^']*'|\b(click|param)\s*=/gi, (s, key: string) => (key ? `${key.toLowerCase()}=` : s));
            return `<${name}${attrs}>`;
        }
        if (close) {
            if (stack[stack.length - 1] !== close.toLowerCase()) return `&lt;/${close}&gt;`;
            stack.pop();
            return tag;
        }
        return tag === '<' ? '&lt;' : tag === '>' ? '&gt;' : '\n';
    });
}

export function parse (value: string, color: string): { text: string; spans: Span[] } {
    if (!/[<&]/.test(value)) return { text: value, spans: [{ start: 0, end: value.length, color }] };
    const spans: Span[] = [];
    let text = '';
    parser ??= new HtmlTextParser();
    for (const part of parser.parse(normalize(value))) {
        const start = text.length;
        text += part.text!;
        const { color: literal, underline, event } = part.style || {};
        let fill = color;
        if (literal) {
            const resolved = /^#?[a-f\d]{4}$/i.test(literal) ? new Color().fromHEX(literal) : Color[literal.toUpperCase()];
            if (resolved instanceof Color) fill = resolved.toCSS(resolved.a === 255 ? '#rrggbb' : '#rrggbbaa');
            else if (/^#?(?:[a-f\d]{8}|[a-f\d]{6}|[a-f\d]{3})$/i.test(literal)) fill = literal[0] === '#' ? literal : `#${literal}`;
        }
        const link = event?.click ? { click: event.click, param: event.param || '' } : undefined;
        spans.push({ start, end: text.length, color: fill, underline, link });
    }
    return { text, spans };
}

let pairs: string | undefined;

// Resolve only the orientation and order of paint runs. Shaping, font selection,
// character mirroring and the placement of the glyphs stay with Canvas.
interface Run { start: number; end: number; level: number }
function paintRuns (units: string[], base: boolean): Run[] {
    let cursor = 0;
    const levels: number[] = [];
    function group (level: number, isolate: boolean, override = '', parent = level, adjacent = false, inIsolate = false): void {
        const rtl = !!(level & 1);
        const dir = rtl ? 'R' : 'L';
        // D is a European digit following L, E follows R. N covers Arabic
        // digits and European digits after Arabic. A carries Arabic context.
        const keys: number[] = [];
        const types: string[] = [];
        const outside = parent & 1 ? 'R' : 'L';
        const initial = adjacent && level === parent + 1 ? outside : dir;
        let terminal = dir;
        let context = initial;
        while (cursor < units.length) {
            const i = cursor++;
            const u = units[i];
            const n = u.charCodeAt(0);
            // A stray PDI is neutral. In particular, it cannot pop an
            // embedding or override unless an enclosing isolate exists.
            if (n === 0x2069 && !inIsolate) {
                keys.push(i);
                types.push(override);
                continue;
            }
            if (n === 0x2069 || n === 0x202c) {
                if (level > +base && !isolate && n === 0x202c
                    && (rtl ? /^[\u202b\u202e]/ : /^[\u202a\u202d]/).test(units[cursor])) {
                    override = units[cursor++].charCodeAt(0) >= 0x202d ? dir : '';
                    continue;
                }
                if (level > +base && (!isolate || n === 0x2069)) {
                    if (!isolate && n === 0x2069) --cursor;
                    if (!isolate && level === parent + 1 && /^[\u202a-\u202e]/.test(units[cursor])) terminal = outside;
                    break;
                }
                continue;
            }
            const inner = n >= 0x2066 && n <= 0x2068;
            let t = override;
            if (inner || (n >= 0x202a && n <= 0x202e)) {
                if (level >= 124) continue;
                const right = n === 0x2068 ? getFirstStrongDirection(units, cursor) === 'rtl'
                    : n === 0x2067 || n === 0x202b || n === 0x202e;
                const side = right ? 'R' : 'L';
                group(
                    right ? (level + 1) | 1 : (level + 2) & ~1,
                    inner,
                    n === 0x202d || n === 0x202e ? side : '',
                    level,
                    !inner && units[i - 1] === '\u202c',
                    inner || inIsolate,
                );
                if (!inner) context = t = side;
                else if (units[cursor - 1] === '\u2069') {
                    keys.push(i, cursor - 1);
                    types.push(t, t);
                    continue;
                }
            } else if (/^[\u200b-\u200d\u2060\ufeff\u00ad]/.test(u)) continue;
            else if (!t) {
                t = kind(u.codePointAt(0)!);
                if (t === 'A' || t === 'L' || t === 'R') context = t;
                else if (t === 'E') t = context === 'A' ? 'N' : context === 'L' ? 'D' : 'E';
                else if (t === 'M') t = types[types.length - 1] || dir;
                else if (t === '_') t = '';
            }
            keys.push(i);
            types.push(t === 'A' ? 'R' : t);
        }
        const count = keys.length;
        const char = (i: number): string => units[keys[i]];
        for (let i = 0; i < count; ++i) {
            if (types[i] !== 'C' && types[i] !== 'S') continue;
            const prev = types[i - 1];
            types[i] = prev === types[i + 1] && (prev === 'E' || prev === 'D'
                || prev === 'N' && types[i] === 'C') ? prev : '';
        }
        for (let i = 0; i < count; ++i) {
            if (types[i] !== 'T') continue;
            const start = i;
            while (types[i + 1] === 'T') ++i;
            const before = types[start - 1];
            const neighbor = before === 'E' || before === 'D' ? before : types[i + 1];
            types.fill(neighbor === 'E' || neighbor === 'D' ? neighbor : '', start, i + 1);
        }
        const edge = (i: number): string => (!types[i] ? '' : types[i] === 'L' || types[i] === 'D' ? 'L' : 'R');
        // Match common bracket pairs, resolving outer pairs first.
        if (!pairs) {
            let code = 0;
            pairs = String.fromCharCode(...BRACKET_DELTAS.map((delta) => code += delta));
        }
        const opens: number[] = [];
        const ends: number[] = [];
        for (let i = 0; i < count; ++i) {
            if (types[i]) continue;
            const k = pairs.indexOf(char(i));
            if (k < 0) continue;
            if (!(k & 1)) { if (opens.length < 63) opens.push(i); } else {
                for (let j = opens.length - 1; j >= 0; --j) {
                    if (char(opens[j]) !== pairs[k - 1]) continue;
                    ends[opens[j]] = i;
                    opens.length = j;
                    break;
                }
            }
        }
        let prev = initial;
        for (let i = 0; i < count; ++i) {
            const end = ends[i];
            for (let j = i + 1; j < end; ++j) {
                const e = edge(j);
                if (e) types[i] = types[end] = e === dir ? dir : prev;
                if (e === dir) break;
            }
            prev = edge(i) || prev;
        }
        for (let i = 0; i < count; ++i) if (char(i) === '\t') types[i] = dir;
        for (let i = 0; i < count; ++i) {
            if (!types[i]) {
                let j = i + 1;
                while (j < count && !types[j]) ++j;
                const before = edge(i - 1) || initial;
                types.fill(before === (edge(j) || terminal) ? before : dir, i, j);
            }
            const k = keys[i];
            if (/^[\u202a-\u202e]/.test(units[k])) continue;
            levels[k] = types[i] === 'R' ? level | 1 : edge(i) === 'L' ? level + (level & 1) : (level + 2) & ~1;
        }
    }
    group(+base, false);
    const runs: Run[] = [];
    let top = 0;
    for (let i = 0; i < units.length;) {
        const start = i; const level = levels[i++];
        if (level == null) continue;
        while (levels[i] === level) ++i;
        runs.push({ start, end: i, level });
        top = Math.max(top, level);
    }
    // Only reverse run indices. The actual drawing input remains logical.
    for (; top; --top) {
        for (let i = 0; i < runs.length;) {
            if (runs[i].level < top) { ++i; continue; }
            let j = i++;
            while (i < runs.length && runs[i].level >= top) ++i;
            for (let k = i - 1; j < k; ++j, --k) {
                const tmp = runs[j];
                runs[j] = runs[k];
                runs[k] = tmp;
            }
        }
    }
    return runs;
}

// The invisible Arabic Letter Mark has the same bidi class as a real letter.
function isArabicLetter (unit: string): boolean {
    return unit !== '\u061c' && kind(unit.codePointAt(0)!) === 'A';
}

// Only paint boundaries need visual positions. Canvas still shapes the complete line.
// A span may appear in several disjoint visual regions in a bidirectional paragraph.
export function project (line: Line, spans: Span[], measure: Measure): Piece[] {
    const { text, from, prefixLength, rtl, width } = line;
    if (!spans.length || !text) return [];
    let first = 0;
    let high = spans.length;
    while (first < high) {
        const mid = (first + high) >> 1;
        if (spans[mid].end <= from) first = mid + 1;
        else high = mid;
    }
    // Replayed controls influence bidi levels but have no source characters.
    // Keep them in the first paint span without shifting any subsequent tag.
    const offset = from - prefixLength;
    if (spans[first].end >= offset + text.length) return [{ ...spans[first], text: text.slice(prefixLength), rtl, x: 0, width }];
    const units = clusters(text);
    const boundaries = clusterOffsets(units);
    const paint: Span[] = [];
    for (let i = 0; i < units.length; ++i) {
        while (offset + boundaries[i] >= spans[first].end) ++first;
        paint.push(spans[first]);
    }
    const pieces: Piece[] = [];
    let x = 0;
    for (const run of paintRuns(units, rtl)) {
        const start = boundaries[run.start]; const end = boundaries[run.end]; const reverse = !!(run.level & 1);
        const parts: number[] = [];
        for (let i = run.start; i < run.end; ++i) {
            if (i === run.start || paint[i] !== paint[i - 1]) parts.push(i);
        }
        const total = measure(text.slice(start, end), reverse);
        let pos = 0;
        for (let j = 0; j < parts.length; ++j) {
            const fromUnit = parts[j];
            const toUnit = parts[j + 1] ?? run.end;
            const to = boundaries[toUnit];
            // Average prefix and suffix advances to reduce the bias of an isolated joining form.
            let next = to === end ? total : Math.max(pos, Math.min(
                total,
                (measure(text.slice(start, to), reverse) + total - measure(text.slice(to, end), reverse)) / 2,
            ));
            // Isolated advances can collapse either side of an Arabic join.
            // Share only the remaining run by grapheme count in that case.
            if (to < end && (next === pos || next === total)
                && isArabicLetter(units[toUnit - 1]) && isArabicLetter(units[toUnit])) {
                next = pos + (total - pos) * (toUnit - fromUnit) / (run.end - fromUnit);
            }
            // An invisible isolate can share the next visible run's x. It must
            // not start a paint strip that extends to the edge of the line.
            if (next > pos) {
                pieces.push({ ...paint[fromUnit],
                    text: text.slice(Math.max(prefixLength, boundaries[fromUnit]), to),
                    rtl: reverse,
                    x: x + (reverse ? total - next : pos),
                    width: next - pos });
            }
            pos = next;
        }
        x += total;
    }
    const scale = x ? width / x : 1;
    for (const p of pieces) { p.x *= scale; p.width *= scale; }
    return pieces.sort((a, b) => a.x - b.x);
}
