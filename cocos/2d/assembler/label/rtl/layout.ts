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
import { clusterOffsets, clusters, getFirstStrongDirection, kind, paintColor, selectDirection } from './text';
import { parse, project } from './rich-layout';
import { composite, multicolor, underline } from './rich-paint';
import type { UITransform } from '../../../framework/ui-transform';

export interface Options {
    fontSize: number; fontFamily: string; lineHeight: number;
    /** Outer width for RESIZE_HEIGHT or bounded RichText, including padding. Zero is a real constraint. */
    fixedWidth?: number;
    align: number;
    /** Canvas CSS color. Also accepts #RRGGBBAA on native Canvas. */
    color: string;
    rich: boolean;
}
export interface Link { click: string; param: string }
export interface Paint { color: string; underline?: boolean; link?: Link }
export interface Piece extends Paint { x: number; width: number; rtl: boolean; text: string }
export interface Line { from: number; prefixLength: number; text: string; x: number; width: number; rtl: boolean; pieces: Piece[] }
export interface Layout { width: number; height: number; lines: Line[]; lineHeight: number }
export type Measure = (s: string, rtl: boolean) => number;

function inset (size: number): number {
    return Math.max(1, Math.ceil(size * 0.1));
}

// Preserve the empty line box without creating a bitmap or a rich child.
export function setEmptySize (trans: UITransform, size: number, lineHeight: number, fixedWidth?: number): void {
    const pad = 2 * inset(size);
    trans.setContentSize(fixedWidth ?? pad, (lineHeight || Math.ceil(size * 1.4)) + pad);
}

// Canvas resolves each draw as a new paragraph. Replay open bidi controls
// and the previous strong direction so a soft break in "iPhone 15 Pro"
// does not turn its second line into "Pro 15". Never carry across a newline.
function continuation (units: string[], start: number, end: number, scopes: string[]): string {
    for (let i = start; i < end; ++i) {
        const unit = units[i];
        const top = scopes.length - 1;
        if (unit === '\u2069') {
            // PDI also terminates any embeddings inside the matching isolate.
            for (let j = top; j; --j) {
                if (scopes[j] >= '\u2066') {
                    scopes.length = j;
                    break;
                }
            }
        } else if (unit === '\u202c') {
            if (top && scopes[top] < '\u2066') scopes.pop();
        } else if (/^[\u202a-\u202e\u2066-\u2068]/.test(unit)) {
            if (top >= 125) continue;
            // Resolve FSI using the original paragraph, before its first strong
            // character disappears from the remainder of the line.
            if (unit === '\u2068') scopes.push(getFirstStrongDirection(units, i + 1) === 'rtl' ? '\u2067' : '\u2066');
            else scopes.push(unit);
        } else {
            const type = kind(unit.codePointAt(0)!);
            if (type !== 'L' && type !== 'R' && type !== 'A') continue;
            const opener = top ? scopes[top][0] : '';
            const ltr = opener === '\u2066' || opener === '\u202a';
            scopes[top] = (type === 'L') === ltr ? opener : opener + (ltr ? '\u200f' : '\u200e');
        }
    }
    return scopes.join('');
}

// The bitmap renderer, styled TTF lines and SHRINK trials must use the same
// grapheme boundaries. Report UTF-16 offsets for styled spans and the measured
// advance so a trial can reject a single grapheme that exceeds the width.
function wrapRTL (
    text: string,
    limit: number,
    measure: Measure,
    push: (line: string, from: number, advance: number, prefixLength: number) => void,
): void {
    const entire = measure(text, true);
    if (entire <= limit) {
        push(text, 0, entire, 0);
        return;
    }
    const units = clusters(text);
    const boundaries = clusterOffsets(units);
    const explicit = /[\u202a-\u202e\u2066-\u2069]/.test(text);
    const scopes = [''];
    const canBreak = (i: number): boolean => i === units.length || /^[ \t]/.test(units[i]) || /[ \t\u200b\u3000-\u9fff-]/.test(units[i - 1]);
    let splitUntil = 0;
    let previous = 0;
    for (let start = 0; start < units.length;) {
        // A strong character already establishes its own direction. Most
        // wrapped paragraphs need no scan of the preceding line at all.
        const prefix = start && (explicit || !/^[LRA]$/.test(kind(units[start].codePointAt(0)!)))
            ? continuation(units, previous, start, scopes) : '';
        previous = start;
        const slice = (to: number): string => prefix + text.slice(boundaries[start], boundaries[to]);
        let lo = start + 1;
        let hi = lo;
        while (hi < units.length && measure(slice(hi), true) <= limit) {
            lo = hi;
            hi = Math.min(units.length, start + 2 * (hi - start));
        }
        // If even the first grapheme overflowed, probe just its joined pair.
        // This also works inside a word already known to need splitting.
        if (hi === lo && hi < units.length && !canBreak(hi)) ++hi;
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (measure(slice(mid), true) <= limit) lo = mid;
            else hi = mid - 1;
        }
        let end = lo;
        while (end > start && !canBreak(end)) --end;
        // Joining can make a word narrower than its first grapheme, even
        // after another word on this line. Retry at the next whole word end.
        if (lo < units.length && lo >= splitUntil && (end === start || /^[RA]$/.test(kind(units[lo].codePointAt(0)!)))) {
            let wordEnd = lo + 1;
            while (!canBreak(wordEnd)) ++wordEnd;
            if (measure(slice(wordEnd), true) <= limit) end = wordEnd;
            // Once a word needs splitting, avoid rescanning its suffix on every line.
            else if (end === start) splitUntil = wordEnd;
        }
        if (end === start) end = lo;
        const line = end === units.length ? slice(end) : slice(end).replace(/[ \t]+$/, '');
        if (line.length > prefix.length || end === units.length) push(line, boundaries[start], measure(line, true), prefix.length);
        while (end < units.length && /^[ \t]$/.test(units[end])) ++end;
        start = end;
    }
}

// SHRINK only needs the line count. Reject a size that cannot fit even
// one grapheme. The final pass collects the lines for the TTF effect passes.
export function wrapTTF (text: string, limit: number, measure: Measure, lines?: string[]): number {
    let count = 0;
    wrapRTL(text, limit, measure, (line, _from, width) => {
        lines?.push(line);
        count = width > limit ? Infinity : count + 1;
    });
    return count;
}

export function layout (value: string, style: Options, measure: Measure, fit?: (data: Layout) => void): Layout {
    let normalized = value.replace(/\r\n?/g, '\n');
    const doc = USE_RTL_RICH_TEXT && style.rich ? parse(normalized, style.color) : null;
    if (doc) normalized = doc.text;
    let offset = 0;
    const lines: Line[] = [];
    let width = 0;
    const limit = style.fixedWidth === undefined ? 0 : Math.max(1, style.fixedWidth - 2 * inset(style.fontSize));
    const paragraphs = normalized.split('\n');
    const push = (text: string, from: number, advance: number, prefixLength: number): void => {
        width = Math.max(width, advance);
        lines.push({ from: offset + from, prefixLength, text, rtl: true, x: 0, width: advance, pieces: [] });
    };
    for (const text of paragraphs) {
        wrapRTL(text, limit || Infinity, measure, push);
        if (USE_RTL_RICH_TEXT) offset += text.length + 1;
    }
    // An oversized grapheme stays intact. Its ink is clipped by the canvas
    // instead of widening the node or scaling it horizontally.
    if (limit) width = limit;
    const lineHeight = style.lineHeight || Math.ceil(style.fontSize * 1.4);
    const data = { width, lines, lineHeight, height: lineHeight * lines.length };
    // Keep the original breaks. Resolve alignment and paint spans once, after
    // the backing font has been selected and its advances are known.
    fit?.(data);
    for (const line of lines) {
        line.x = style.align * (data.width - line.width) / 2;
        if (USE_RTL_RICH_TEXT && doc) line.pieces = project(line, doc.spans, measure);
    }
    return data;
}

export function hit (data: Layout, x: number, y: number): Link | undefined {
    const line = data.lines[Math.floor(y / data.lineHeight)];
    return line?.pieces.find((p) => x >= line.x + p.x && x < line.x + p.x + p.width)?.link;
}

export interface Bitmap {
    layout: Layout;
    /** Distance to the first line box, independent of the lower inset. */
    padding: number;
    height: number;
    width: number;
    horizontalInset: number;
    border: number;
    scale: number;
    /** Hosts with a partial Canvas interface can still paint the line in one color. */
    degraded: boolean;
}

// Each edge can be uploaded independently. The atlas also writes the four
// corners for tiny frames, which always take the full fallback below.
export const Edge = { left: 1, right: 2, top: 4, bottom: 8, all: 15 };

export function inkEdges (canvas: HTMLCanvasElement, bitmap: Bitmap, _size: number): number {
    const { width, height } = canvas;
    if (width <= 8 || height <= 8) return Edge.all;
    const ctx = canvas.getContext('2d')!;
    let mask = 0;
    if ('_nativeObj' in ctx) {
        // JSB exposes the RGBA snapshot used for the source upload. Check only
        // its perimeter. Never request a Web canvas pixel readback.
        const pixels = (canvas as HTMLCanvasElement & { _data?: ImageData })._data?.data;
        if (pixels?.length !== width * height * 4 || pixels.byteOffset % 4) return Edge.all;
        const rgba = new Uint32Array(pixels.buffer, pixels.byteOffset, width * height);
        for (let x = 0; x < width; ++x) {
            if (rgba[x]) mask |= Edge.top;
            if (rgba[rgba.length - width + x]) mask |= Edge.bottom;
        }
        for (let i = 0; i < rgba.length; i += width) {
            if (rgba[i]) mask |= Edge.left;
            if (rgba[i + width - 1]) mask |= Edge.right;
        }
        return mask;
    }

    // Measure the exact text and origin used by fillText.
    const { padding, scale, layout } = bitmap;
    const format = selectDirection(ctx, true);
    for (let i = 0; i < layout.lines.length; ++i) {
        const line = layout.lines[i];
        if (!line.text) continue;
        const x = (bitmap.horizontalInset + line.x) * scale;
        const y = (padding + (i + 0.5) * layout.lineHeight) * scale;
        const bounds = ctx.measureText(format(line.text));
        if (!(bounds.actualBoundingBoxAscent + bounds.actualBoundingBoxDescent > 0)) return Edge.all;
        let left = x - bounds.actualBoundingBoxLeft;
        let right = x + bounds.actualBoundingBoxRight;
        let bottom = y + bounds.actualBoundingBoxDescent;
        // Underlines can extend beyond the glyph bounds.
        if (USE_RTL_RICH_TEXT) {
            for (const p of line.pieces) {
                if (!p.underline) continue;
                left = Math.min(left, x + p.x * scale);
                right = Math.max(right, x + (p.x + p.width) * scale);
                bottom = Math.max(bottom, y + 0.5 * _size * scale + Math.max(1, scale));
            }
        }
        // Require three full pixels of clearance for antialiasing. Missing metrics
        // fail the comparisons and force the corresponding gutter writes.
        if (!(left >= 3)) mask |= Edge.left;
        if (!(right <= width - 3)) mask |= Edge.right;
        if (!(y - bounds.actualBoundingBoxAscent >= 3)) mask |= Edge.top;
        if (!(bottom <= height - 3)) mask |= Edge.bottom;
    }
    return mask;
}

export function drawBitmap (
    canvas: HTMLCanvasElement,
    text: string,
    style: Options,
    density: number,
    limit: number,
    needsBorder?: (w: number, h: number) => boolean,
): Bitmap {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Error('RTL Text requires a 2D canvas');
    const size = style.fontSize;
    const font = (scale: number): string => `${Math.max(1, Math.round(size * scale))}px ${style.fontFamily}`;
    const scale = Math.max(1, Math.round(size * density)) / size;
    ctx.font = font(scale);
    const pad = inset(size);
    let ratio = scale;
    let w = 0;
    let h = 0;
    let padding = pad;
    let horizontalInset = pad;
    // Reuse the final wrap measurement when checking the ink bounds.
    // A single marked line still needs only one Canvas measurement.
    ctx.textBaseline = 'middle';
    let measured = '';
    let metrics: TextMetrics;
    let direction: boolean | undefined;
    let format: (text: string) => string;
    const measure: Measure = (s, rtl) => {
        if (direction !== rtl) {
            direction = rtl;
            format = selectDirection(ctx, rtl);
        }
        measured = s;
        metrics = ctx.measureText(format(s));
        return metrics.width / ratio;
    };
    const data = layout(text, style, measure, (box) => {
        const { lines, lineHeight } = box;
        // Include precomposed Arabic letters with hamza or madda in the ink
        // check. Only combining marks need the stacked-mark fallback on JSB.
        const margin = (line: Line, top: boolean): number => {
            if (!line) return pad;
            const marked = /[\u0591-\u05bd\u05bf-\u05c7\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u08ca-\u08ff]/.test(line.text);
            if (!marked && !/[\u0622-\u0626]/.test(line.text)) return pad;
            if (line.text !== measured) measure(line.text, true);
            const ink = top ? metrics.actualBoundingBoxAscent : metrics.actualBoundingBoxDescent;
            const reach = ink > 0 ? (ink + 1) / scale : marked ? size * (top ? 1.05 : 0.7) : 0;
            return Math.max(pad, Math.ceil(reach - lineHeight / 2));
        };
        const bottom = margin(lines[lines.length - 1], false);
        padding = margin(lines[0], true);
        h = box.height + padding + bottom;
        w = style.fixedWidth ?? box.width + pad * 2;
        if (style.fixedWidth !== undefined) horizontalInset = (Math.max(1, w) - box.width) / 2;
        const cap = limit / Math.max(w, h);
        if (cap >= scale) return;

        // Android advances can change nonlinearly with integer font size.
        // Re-measure only when capped. A smaller font may still need a few
        // more pixels than predicted, so verify the actual longest line.
        const bounded = style.fixedWidth !== undefined;
        const clip = bounded && lines.some((line) => line.width > box.width);
        const minimum = bounded ? box.width : 0;
        let px = Math.max(1, Math.floor(size * cap));
        do {
            ratio = px / size;
            ctx.font = font(ratio);
            let longest = minimum;
            for (const line of lines) {
                line.width = measure(line.text, true);
                longest = Math.max(longest, line.width);
            }
            // Keep intentional overflow for a grapheme wider than the line.
            if (clip) break;
            box.width = longest;
            const pixels = (longest + 2 * horizontalInset) * ratio;
            if (pixels <= limit) break;
            px = Math.min(px - 1, Math.ceil(px * limit / pixels));
        } while (px > 0);
    });
    const visibleWidth = Math.min(limit, Math.ceil((data.width + 2 * horizontalInset) * ratio));
    const visibleHeight = Math.min(limit, Math.ceil(h * ratio));
    const border = Math.max(visibleWidth, visibleHeight) + 2 <= limit && needsBorder?.(visibleWidth, visibleHeight) ? 1 : 0;
    const width = visibleWidth + 2 * border;
    const height = visibleHeight + 2 * border;
    const resized = canvas.width !== width || canvas.height !== height;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const result = { layout: data, padding, height: h, width: w, horizontalInset, border, scale: ratio, degraded: false };
    const canClip = USE_RTL_RICH_TEXT && typeof ctx.clip === 'function' && typeof ctx.rect === 'function'
        && typeof ctx.save === 'function' && typeof ctx.restore === 'function' && typeof ctx.beginPath === 'function';
    if (USE_RTL_RICH_TEXT && !canClip && style.rich && data.lines.some(multicolor)) {
        if (composite(canvas, ctx, result, style, font(ratio))) return result;
        result.degraded = true;
    }
    // Web Canvas resizing already cleared the backing store.
    if (!resized || '_nativeObj' in ctx) ctx.clearRect(0, 0, width, height);
    ctx.font = font(ratio);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const paintText = selectDirection(ctx, true);
    for (let i = 0; i < data.lines.length; ++i) {
        const line = data.lines[i];
        if (!line.text) continue;
        const x = border + (horizontalInset + line.x) * ratio;
        const y = border + (padding + (i + 0.5) * data.lineHeight) * ratio;
        const str = paintText(line.text);
        let color = style.color;
        if (USE_RTL_RICH_TEXT && canClip && multicolor(line)) {
            // Repaint the same shaped line, rounding shared edges once to avoid alpha seams.
            let left = 0;
            for (let k = 0; k < line.pieces.length;) {
                const piece = line.pieces[k++];
                while (k < line.pieces.length && line.pieces[k].color === piece.color) ++k;
                const right = k < line.pieces.length ? Math.round(x + line.pieces[k].x * ratio) : width;
                if (right <= left) continue;
                ctx.save();
                ctx.beginPath();
                ctx.rect(left, 0, right - left, height);
                ctx.clip();
                ctx.fillStyle = paintColor(piece.color);
                ctx.fillText(str, x, y);
                ctx.restore();
                left = right;
            }
            underline(ctx, line, x, y, ratio, style.fontSize, width, height);
            continue;
        }
        const first = USE_RTL_RICH_TEXT ? line.pieces[0] : undefined;
        if (first) color = first.color;
        ctx.fillStyle = paintColor(color);
        ctx.fillText(str, x, y);
        if (USE_RTL_RICH_TEXT) underline(ctx, line, x, y, ratio, style.fontSize, width, height);
    }
    return result;
}
