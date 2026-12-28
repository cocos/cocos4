/*
 Copyright (c) 2017-2023 Xiamen Yaji Software Co., Ltd.

 http://www.cocos.com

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

import { JSB, OPPO, VIVO, WECHAT, WECHAT_MINI_PROGRAM } from 'internal:constants';
import { OS } from '../../../pal/system-info/enum-type';
import { sys } from '../../core';
import { ccwindow } from '../../core/global-exports';
import { BufferTextureCopy, deviceManager, Format, FormatInfos, TextureInfo, TextureType, TextureUsageBit } from '../../gfx';
import { PixelFormat } from './asset-enum';
import type { ImageAsset } from './image-asset';

type Pixels = Uint8Array | Uint8ClampedArray;

/** Uncompressed pixel rows. Memory images keep their format, decoded images are read as RGBA8. */
export class ImagePixels {
    constructor (
        public readonly data: Pixels,
        public readonly format: PixelFormat,
        private readonly _width: number,
        private readonly _height: number,
    ) {}

    /** Return tightly packed rows for a rectangle with a top-left origin. */
    public region (left: number, top: number, width: number, height: number): Pixels | null {
        if (left < 0 || top < 0 || width <= 0 || height <= 0
            || left + width > this._width || top + height > this._height) return null;
        const bytes = FormatInfos[this.format].size;
        const stride = this._width * bytes;
        const rowSize = width * bytes;
        const start = top * stride + left * bytes;
        if (stride === rowSize || height === 1) return this.data.subarray(start, start + rowSize * height);
        const result = new Uint8Array(rowSize * height);
        for (let y = 0; y < height; ++y) {
            const offset = start + y * stride;
            result.set(this.data.subarray(offset, offset + rowSize), y * rowSize);
        }
        return result;
    }
}

/** Reuse one scratch canvas when reading a batch of images such as a cube atlas. */
export class ImagePixelReader {
    private _canvas: HTMLCanvasElement | null = null;

    public read (image: ImageAsset): ImagePixels | null {
        const { data, width, height, format } = image;
        if (!data || width <= 0 || height <= 0 || image.isCompressed) return null;
        if (ArrayBuffer.isView(data)) {
            const bytes = FormatInfos[format]?.size;
            if (!bytes || data.byteLength < width * height * bytes) return null;
            return new ImagePixels(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), format, width, height);
        }

        try {
            // JSB images may be opaque. Canvas readback returns incorrect pixels on
            // iOS WeChat, OPPO and vivo, even when drawImage/getImageData succeed.
            if (JSB || OPPO || VIVO || ((WECHAT || WECHAT_MINI_PROGRAM) && sys.os === OS.IOS)) {
                const device = deviceManager.gfxDevice;
                if (!device || Math.max(width, height) > device.capabilities.maxTextureSize) return null;
                const usage = TextureUsageBit.TRANSFER_SRC | TextureUsageBit.TRANSFER_DST | TextureUsageBit.SAMPLED;
                const texture = device.createTexture(new TextureInfo(TextureType.TEX2D, usage, Format.RGBA8, width, height));
                try {
                    const copy = new BufferTextureCopy();
                    copy.texExtent.width = width;
                    copy.texExtent.height = height;
                    const pixels = new Uint8Array(width * height * 4);
                    device.copyTexImagesToTexture([data], texture, [copy]);
                    device.copyTextureToBuffers(texture, [pixels], [copy]);
                    return new ImagePixels(pixels, PixelFormat.RGBA8888, width, height);
                } finally {
                    texture.destroy();
                }
            }

            const canvas = this._canvas ??= ccwindow.document.createElement('canvas');
            if (canvas.width !== width) canvas.width = width;
            if (canvas.height !== height) canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.clearRect(0, 0, width, height);
            ctx.drawImage(data, 0, 0);
            const pixels = ctx.getImageData(0, 0, width, height).data;
            if (pixels.length < width * height * 4) return null;
            return new ImagePixels(pixels, PixelFormat.RGBA8888, width, height);
        } catch {
            // Cross-origin content can taint the canvas. Do not reuse it for the next image.
            this._canvas = null;
            return null;
        }
    }
}
