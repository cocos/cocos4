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

import { OPEN_HARMONY } from 'internal:constants';
import { Context, paintColor, selectDirection } from './text';
import type { Bitmap, Line, Options } from './layout';

export function underline (
    ctx: Context,
    line: Line,
    x: number,
    y: number,
    scale: number,
    size: number,
    width: number,
    height: number,
    color?: string,
): void {
    for (const p of line.pieces) {
        if (!p.underline || (OPEN_HARMONY && color && p.color !== color)) continue;
        // Android's setPixels requires the rectangle to be inside the current viewport.
        const left = Math.max(0, x + p.x * scale);
        const right = Math.min(width, x + (p.x + p.width) * scale);
        const top = y + 0.5 * size * scale;
        if (left >= right || top >= height) continue;
        ctx.fillStyle = paintColor(p.color);
        ctx.fillRect(left, top, right - left, Math.min(height - top, Math.max(1, scale)));
    }
}

// JSB snapshots contain straight RGBA. Composite in logical line order so ink
// outside a line box survives transparent pixels in the next line.
function over (
    dest: Uint8ClampedArray,
    stride: number,
    src: Uint8ClampedArray,
    pitch: number,
    offset: number,
    x: number,
    y: number,
    width: number,
): void {
    const row = width * 4;
    for (let i = offset * 4, d = (y * stride + x) * 4; i < src.length; i += pitch * 4 - row, d += stride * 4) {
        const end = i + row;
        for (let j = d; i < end; i += 4, j += 4) {
            const a = src[i + 3];
            if (!a) continue;
            if (a === 255 || !dest[j + 3]) {
                dest[j] = src[i];
                dest[j + 1] = src[i + 1];
                dest[j + 2] = src[i + 2];
                dest[j + 3] = a;
            } else {
                const b = dest[j + 3] * (1 - a / 255);
                for (let k = 0; k < 3; ++k) dest[j + k] = (src[i + k] * a + dest[j + k] * b) / (a + b);
                dest[j + 3] = a + b;
            }
        }
    }
}

interface Stripe { left: number; right: number; color: string }

// A repeated color can share one shaped line. Only merge when the gaps between
// its visual spans cost at most one extra row of pixels across all colors.
function paintGroups (line: Line, x: number, scale: number, width: number): Stripe[][] {
    const groups = new Map<string, Stripe[]>();
    let left = 0;
    let gaps = 0;
    for (let k = 0; left < width && k < line.pieces.length;) {
        const { color } = line.pieces[k++];
        while (k < line.pieces.length && line.pieces[k].color === color) ++k;
        // At the minimum font size a line can still exceed the destination stride.
        const right = k < line.pieces.length ? Math.min(width, Math.round(x + line.pieces[k].x * scale)) : width;
        if (right <= left) continue;
        let spans = groups.get(color);
        if (spans) {
            gaps += left - spans[spans.length - 1].right;
        } else {
            spans = [];
            groups.set(color, spans);
        }
        spans.push({ left, right, color });
        left = right;
    }
    const result = Array.from(groups.values());
    if (OPEN_HARMONY || gaps <= width) return result;
    const separate: Stripe[][] = [];
    for (const spans of result) for (const span of spans) separate.push([span]);
    return separate;
}

// JSB has no clip. Its adapter publishes putImageData to both ImageAsset and
// uploadData. A temporary viewport limits readbacks to the current span and line.
// Integer offsets preserve the raster origin. Each pass shapes the entire line.
export function composite (
    canvas: HTMLCanvasElement,
    ctx: Context,
    bitmap: Bitmap,
    style: Options,
    font: string,
): boolean {
    type Viewport = HTMLCanvasElement & { readonly _data?: ImageData; _destroy?(): void };
    if (!('_nativeObj' in ctx) || !('_data' in canvas) || !ctx.createImageData || !ctx.putImageData
        || typeof document === 'undefined') return false;
    const { layout: data, scale, border, horizontalInset, padding } = bitmap;
    const { width, height } = canvas;
    const out = ctx.createImageData(width, height);
    const radius = Math.ceil(Math.max(data.lineHeight / 2, 1.5 * style.fontSize) * scale);
    const h = Math.min(2 * radius + 1, height);
    const view: Viewport = document.createElement('canvas');
    view.height = h;
    let paintText: ((text: string) => string) | undefined;
    try {
        for (let i = 0; i < data.lines.length; ++i) {
            const line = data.lines[i];
            if (!line.text) continue;
            const x = border + (horizontalInset + line.x) * scale;
            const y = border + (padding + (i + 0.5) * data.lineHeight) * scale;
            const top = Math.max(0, Math.min(height - h, Math.floor(y) - radius));
            for (const spans of paintGroups(line, x, scale, width)) {
                // OpenHarmony lays out text at the buffer width. Keep the original
                // line viewport and crop each color only when copying its pixels.
                const { color } = spans[0];
                const left = OPEN_HARMONY ? 0 : spans[0].left;
                const w = OPEN_HARMONY ? width : spans[spans.length - 1].right - left;
                if (view.width !== w) {
                    view.width = w;
                    paintText = undefined;
                }
                const pen = view.getContext('2d');
                if (!pen) return false;
                pen.clearRect(0, 0, w, h);
                pen.font = font;
                pen.textAlign = 'left';
                pen.textBaseline = 'middle';
                pen.fillStyle = paintColor(color);
                paintText ??= selectDirection(pen, true);
                pen.fillText(paintText(line.text), x - left, y - top);
                underline(pen, line, x - left, y - top, scale, style.fontSize, w, h, color);
                const pixels = view._data?.data;
                if (pixels?.length !== w * h * 4) return false;
                for (const span of spans) {
                    over(out.data, width, pixels, w, span.left - left, span.left, top, span.right - span.left);
                }
            }
        }
    } finally {
        view._destroy?.();
    }
    ctx.putImageData(out, 0, 0);
    return true;
}

export function multicolor (line: Line): boolean {
    const first = line.pieces[0];
    return !!first && line.pieces.some((p) => p.color !== first.color);
}
