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
import { Color, Rect } from '../../../../core';
import { director } from '../../../../game/director';
import { ImageAsset, Texture2D } from '../../../../asset/assets';
import type { SpriteFrame } from '../../../assets';
import type { Label } from '../../../components/label';
import type { DynamicAtlasTexture } from '../../../utils/dynamic-atlas/atlas';
import { dynamicAtlasManager as atlas } from '../../../utils/dynamic-atlas/atlas-manager';
import type { TextProcessing } from '../text-processing';
import { Bitmap, drawBitmap, Edge, inkEdges, setEmptySize } from './layout';
import { resetDirection } from './text';

/** Runtime-only inputs and hit geometry for the internal paragraph renderer. */
export interface RTLParagraphLabel extends Label {
    _rtlFontColor: Color;
    _rtlMaxWidth: number;
    _rtlBitmap?: Bitmap;
}

// Only opt in on individual frames. Leave the project's global size limit and other sprites alone.
// Budget the area of one maximum square, and leave room for a second frame and the atlas gutters.
function canPackWide (w: number, h: number): boolean {
    const max = atlas.maxFrameSize;
    return w > max && w * h <= max * max && 2 * w + 6 <= atlas.textureSize;
}

function hasRoomForBorder (w: number, h: number): boolean {
    if (w <= atlas.maxFrameSize || !canPackWide(w + 2, h + 2)) return false;
    // Account for the atlas's leading 2 px and the gap after each frame.
    const slots = (n: number): number => Math.floor((atlas.textureSize - 2) / (n + 2));
    return slots(w) === slots(w + 2) && slots(h) === slots(h + 2);
}

// Keep the same slot and mirror the engine's gutter writes for the unpadded case.
// A transition from ink at the edge to empty space also has to erase old texels.
function updatePage (page: DynamicAtlasTexture, image: ImageAsset, frame: SpriteFrame, border: number, gutters: number): void {
    const { x, y } = frame.rect;
    if (gutters) {
        if (image.width <= 8 || image.height <= 8) {
            for (const dx of [-1, 1]) {
                for (const dy of [-1, 1]) page.drawTextureAt(image, x + dx, y + dy);
            }
        }
        if (gutters & Edge.left) page.drawTextureAt(image, x - 1, y);
        if (gutters & Edge.right) page.drawTextureAt(image, x + 1, y);
        if (gutters & Edge.top) page.drawTextureAt(image, x, y - 1);
        if (gutters & Edge.bottom) page.drawTextureAt(image, x, y + 1);
    }
    page.drawTextureAt(image, x - border, y - border);
}

/** Restore the label's own texture before releasing it. The atlas page may be shared. */
export function clearRTL (comp: Label, autoHeight: boolean): void {
    comp.detachTtfSpriteFrame();
    const trans = comp.node._getUITransformComp()!;
    const frame = comp.ttfSpriteFrame!;
    const source = frame.texture as Texture2D;
    if (source.image) {
        source.image.destroy();
        source.destroy();
        frame.texture = new Texture2D();
        const { canvas } = comp.assemblerData!;
        canvas.width = canvas.height = 1;
    }
    frame.packable = false;
    frame._hasAtlasBorder = false;
    comp.textLayoutData.canvasSize.set(0, 0);
    comp.actualFontSize = Math.max(1, comp.fontSize);
    if (autoHeight) setEmptySize(trans, comp.actualFontSize, comp.lineHeight, comp.overflow ? trans.width : undefined);
    comp.contentWidth = trans.width;
}

/** Reuse the TTF frame and its source. The page always belongs to the atlas manager. */
export function paintRTL (comp: Label | RTLParagraphLabel, fontFamily: string, density: number, processing: TextProcessing): void {
    const trans = comp.node._getUITransformComp()!;
    const { canvas, context } = comp.assemblerData!;
    const size = Math.max(1, comp.fontSize);
    const rich = USE_RTL_RICH_TEXT && '_rtlFontColor' in comp;
    const color = rich ? comp._rtlFontColor : comp.color;
    const fixedWidth = rich && comp._rtlMaxWidth > 0 ? comp._rtlMaxWidth : comp.overflow ? trans.width : undefined;
    const limit = Math.min(4096, director.root?.device.capabilities.maxTextureSize || 2048);
    const bitmap = drawBitmap(canvas, comp.string, {
        fontSize: size,
        fontFamily,
        lineHeight: comp.lineHeight,
        fixedWidth,
        // The batcher applies Label alpha. A rich paragraph uses a white
        // renderer and bakes each span's own alpha into the canvas instead.
        color: color.toCSS(rich && color.a !== 255 ? '#rrggbbaa' : 'rgb'),
        align: comp.horizontalAlign,
        rich,
    }, density || 1, limit, hasRoomForBorder);
    const { border } = bitmap;
    const { width, height } = canvas;
    const wide = !border && canPackWide(width, height);
    const edges = wide ? atlas.textureBleeding ? inkEdges(canvas, bitmap, size) : Edge.all : 0;
    resetDirection(context!);

    const frame = comp.ttfSpriteFrame!;
    const source = (frame.original?._texture || frame.texture) as Texture2D;
    if (source.image && source.width === width && source.height === height && frame.rect.width === width - 2 * border
        && (!frame.original || border || wide)) {
        source.uploadData(canvas);
        if (frame.original) {
            const gutters = wide && atlas.textureBleeding ? (comp._rtlEdges || 0) | edges : 0;
            updatePage(frame.texture as DynamicAtlasTexture, source.image, frame, border, gutters);
        }
    } else {
        comp.detachTtfSpriteFrame();
        processing.setCanvasUsed(canvas, context);
        comp.textRenderData.texture = frame;
        processing._uploadTexture(comp.textRenderData);
        if (border) frame.rect = new Rect(border, border, width - 2 * border, height - 2 * border);
    }
    frame._hasAtlasBorder = !!border;
    frame.packable = !!border || wide || Math.max(width, height) <= atlas.maxFrameSize;
    comp._rtlEdges = edges;
    // Plain labels never need to retain line strings or paint runs after upload.
    if (USE_RTL_RICH_TEXT && rich) comp._rtlBitmap = bitmap;
    comp.textLayoutData.canvasSize.set(width, height);
    comp.actualFontSize = size;
    comp.contentWidth = bitmap.width;
    trans.setContentSize(comp.contentWidth, bitmap.height);
}
