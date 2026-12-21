/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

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

import { DEBUG, OPPO, VIVO } from 'internal:constants';
import { PixelFormat } from '../../../asset/assets/asset-enum';
import { ImageAsset } from '../../../asset/assets/image-asset';
import type { TextureBase } from '../../../asset/assets/texture-base';
import { Texture2D } from '../../../asset/assets/texture-2d';
import { API, BufferTextureCopy, TextureCopy } from '../../../gfx';
import { cclegacy, js, warnID } from '../../../core';
import { SpriteFrame } from '../../assets/sprite-frame';

export const space = 2;

interface IRegion {
    x: number;
    y: number;
    width: number;
    height: number;
}

interface ITextureInfo {
    region: IRegion;
    frames: SpriteFrame[];
}

// 短边在同一个二次幂区间的空位放在一起，插图时可以直接跳过更小的碎片。
function sizeClass (width: number, height: number): number {
    return 31 - Math.clz32(Math.min(width, height));
}

// 依次覆盖四角、四边和中心。根据防渗色设置只取最后 9、5 或 1 项。
const offsetX = [-1, -1, 1, 1, -1, 1, 0, 0, 0];
const offsetY = [-1, 1, -1, 1, 0, 0, -1, 1, 0];

export class Atlas {
    private declare _texture: DynamicAtlasTexture;
    private declare _width: number;
    private declare _height: number;
    private _free: IRegion[][] = [];
    private _innerTextureInfos = new Map<TextureBase, ITextureInfo>();

    constructor (width: number, height: number) {
        const texture = new DynamicAtlasTexture();
        texture.initWithSize(width, height);
        this._texture = texture;

        this._width = width;
        this._height = height;

        this._addFree(space, space, this._width - space, this._height - space);
    }

    private _addFree (x: number, y: number, width: number, height: number): void {
        if (width <= space || height <= space) return;
        const index = sizeClass(width, height);
        const bucket = this._free[index] || (this._free[index] = []);
        bucket.push({ x, y, width, height });
    }

    // 在线直切。空间不足返回 null，上传失败返回 undefined，后者不应换页重试。
    private _insertTexture (texture: Texture2D): IRegion | null | undefined {
        const width = texture.width + space;
        const height = texture.height + space;
        const free = this._free;
        for (let i = sizeClass(width, height); i < free.length; ++i) {
            const bucket = free[i];
            if (!bucket || !bucket.length) continue;

            // 从最近产生的空位开始，找到第一个放得下的区域就切分。
            for (let j = bucket.length - 1; j >= 0; --j) {
                const region = bucket[j];
                const dw = region.width - width;
                const dh = region.height - height;
                if (dw < 0 || dh < 0) continue;

                // 写入成功后才切分空位，上传失败不会留下碎片或改动现有帧的坐标。
                const bleeding = !!cclegacy.internal.dynamicAtlasManager.textureBleeding;
                if (!this._texture.drawTextureAt(texture.image, region.x, region.y, bleeding, texture)) return undefined;
                bucket[j] = bucket[bucket.length - 1];
                bucket.pop();

                // 沿剩余空间较大的方向保留一整块，另一块只覆盖本次分配的宽或高。
                this._addFree(region.x + width, region.y, dw, dw > dh ? region.height : height);
                this._addFree(region.x, region.y + height, dw > dh ? width : region.width, dh);
                region.width = width;
                region.height = height;
                return region;
            }
        }
        return null;
    }

    /** @engineInternal */
    public hasTexture (texture: TextureBase): boolean {
        return this._innerTextureInfos.has(texture);
    }

    /**
     * @en
     * Append a sprite frame into the dynamic atlas.
     *
     * @zh
     * 添加碎图进入动态图集。
     *
     * @method insertSpriteFrame
     * @param spriteFrame  the sprite frame that will be inserted in the atlas.
     */
    public insertSpriteFrame (spriteFrame: SpriteFrame): {
        x: number;
        y: number;
        texture: DynamicAtlasTexture;
    } | null | undefined {
        const texture = spriteFrame.texture as Texture2D;
        let info = this._innerTextureInfos.get(texture);
        if (info) {
            if (!info.frames.includes(spriteFrame)) info.frames.push(spriteFrame);
        } else {
            if (texture.width <= 0 || texture.height <= 0) return null;
            const region = this._insertTexture(texture);
            if (!region) return region;
            info = { region, frames: [spriteFrame] };
            this._innerTextureInfos.set(texture, info);
        }

        const rect = spriteFrame.rect;
        return {
            x: rect.x + info.region.x,
            y: rect.y + info.region.y,
            texture: this._texture,
        };
    }

    public removeSpriteFrame (spriteFrame: SpriteFrame): void {
        const texture = spriteFrame.original?._texture || spriteFrame.texture;
        const info = this._innerTextureInfos.get(texture);
        if (!info) return;
        js.array.fastRemove(info.frames, spriteFrame);
        if (info.frames.length === 0) this.deleteInnerTexture(texture as Texture2D);
    }

    private _restoreFrames (frames: SpriteFrame[]): void {
        for (let i = 0; i < frames.length; ++i) {
            const frame = frames[i];
            if (frame.isValid && frame.texture === this._texture) frame._resetDynamicAtlasFrame();
        }
    }

    /**
     * @en
     * Delete a texture from the atlas.
     *
     * @zh
     * 从动态图集中删除某张纹理。
     *
     * @method deleteAtlasTexture
     * @param texture  the texture that will be removed from the atlas.
     */
    public deleteInnerTexture (texture: Texture2D): void {
        const info = this._innerTextureInfos.get(texture);
        if (!info) return;
        this._innerTextureInfos.delete(texture);
        this._restoreFrames(info.frames);
        // 纹理尺寸可能已改变，回收时使用原先分配的范围。
        const { x, y, width, height } = info.region;
        this._addFree(x, y, width, height);
    }

    /**
     * @en
     * Whether the atlas is empty.
     *
     * @zh
     * 图集是否为空图集。
     *
     * @method isEmpty
     */
    public isEmpty (): boolean {
        return this._innerTextureInfos.size === 0;
    }

    /**
     * @en
     * Reset the dynamic atlas.
     *
     * @zh
     * 重置该动态图集。
     *
     * @method reset
    */
    public reset (): void {
        this._free.length = 0;
        this._addFree(space, space, this._width - space, this._height - space);

        this._innerTextureInfos.forEach((info) => this._restoreFrames(info.frames));
        this._innerTextureInfos.clear();
    }

    /**
     * @en
     * Reset the dynamic atlas, and destroy the texture of the atlas.
     *
     * @zh
     * 重置该动态图集，并销毁该图集的纹理。
     *
     * @method destroy
    */
    public destroy (): void {
        this.reset();
        this._texture.destroy();
    }
}

export class DynamicAtlasTexture extends Texture2D {
    private readonly _copies: TextureCopy[] = [];
    private readonly _regions: BufferTextureCopy[] = [];
    private readonly _images: (TexImageSource | ArrayBufferView)[] = [];

    /**
     * @en
     * Initialize the render texture.
     *
     * @zh
     * 初始化 render texture。
     *
     * @method initWithSize
     */
    public initWithSize (width: number, height: number, format: number = PixelFormat.RGBA8888): void {
        this.reset({
            width,
            height,
            format,
        });
    }

    /** 将原图及可选的防渗色边缘一次提交到图集。 */
    public drawTextureAt (image: ImageAsset | null, x: number, y: number, bleeding?: boolean, source?: Texture2D): boolean {
        const gfxTexture = this.getGFXTexture();
        if (!image?.isValid || !gfxTexture) return false;

        const gfxDevice = this._getGFXDevice();
        if (!gfxDevice) {
            warnID(16363);
            return false;
        }

        const { width, height, data } = image;
        if (!data || width <= 0 || height <= 0 || (source && (width !== source.width || height !== source.height))) return false;
        const api = gfxDevice.gfxAPI;
        const webgl = api === API.WEBGL || api === API.WEBGL2;
        const count = !bleeding ? 1 : (width <= 8 || height <= 8 ? 9 : 5);
        const buffer = ArrayBuffer.isView(data);
        if (webgl && source?._mip0Source) {
            // 画布可能已被清空或复用，单独更新显存也不会同步原图。
            const needsGPU = source._mip0Source === 'upload' || 'getContext' in data;
            // OPPO 和 vivo 的 copyTexSubImage2D 可能无报错地漏写像素。
            // 开启防渗色时用点采样拷贝边缘，避免为一张普通图片重复上传 5 或 9 次整图。
            const canCopy = !OPPO && !VIVO;
            const useBlit = needsGPU || (!canCopy && count > 1 && !buffer);
            const src = (canCopy || useBlit) && source.getGFXTexture();
            if (src && src.width === width && src.height === height) {
                const copies = this._copies;
                for (let i = 0; i < count; ++i) {
                    const copy = copies[i] || (copies[i] = new TextureCopy());
                    const dx = offsetX[9 - count + i];
                    const dy = offsetY[9 - count + i];
                    copy.srcOffset.x = dx > 0 ? width - 1 : 0;
                    copy.srcOffset.y = dy > 0 ? height - 1 : 0;
                    copy.dstOffset.x = x + dx + copy.srcOffset.x;
                    copy.dstOffset.y = y + dy + copy.srcOffset.y;
                    copy.extent.width = dx ? 1 : width;
                    copy.extent.height = dy ? 1 : height;
                }
                copies.length = count;
                try {
                    if (canCopy && gfxDevice.copyTextureRegions?.(src, gfxTexture, copies)) return true;
                    if (useBlit && gfxDevice.blitTextureRegions?.(src, gfxTexture, copies)) return true;
                } catch {
                    // 部分运行时直接抛出异常，只有原图仍然可信时才能重传。
                }
            }
            if (needsGPU) return false;
        }

        // JSB 的图片接口只接受图片和画布。内存图片直接按图集的 RGBA8 格式上传。
        if (buffer && (image.format !== PixelFormat.RGBA8888 || data.byteLength < width * height * 4)) return false;
        // JSB 需要类型化数组，DataView 只转换视图，不复制像素。
        const pixels = buffer && data instanceof DataView ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : data;
        // GLES 和 Vulkan 支持从 RGBA8 源缓冲区按行跨距取边。WebGL 的图像接口和
        // Metal 的非连续行路径仍按原顺序偏移整图，最后覆盖中心。
        const crop = (webgl && buffer) || api === API.GLES2 || api === API.GLES3 || api === API.VULKAN;
        const regions = this._regions;
        const images = this._images;
        for (let i = 0; i < count; ++i) {
            const region = regions[i] || (regions[i] = new BufferTextureCopy());
            const dx = offsetX[9 - count + i];
            const dy = offsetY[9 - count + i];
            const sx = crop && dx > 0 ? width - 1 : 0;
            const sy = crop && dy > 0 ? height - 1 : 0;
            region.buffOffset = (sy * width + sx) * 4;
            region.buffStride = crop && dx && !dy ? width : 0;
            region.texOffset.x = x + dx + sx;
            region.texOffset.y = y + dy + sy;
            region.texExtent.width = crop && dx ? 1 : width;
            region.texExtent.height = crop && dy ? 1 : height;
            images[i] = pixels;
        }
        regions.length = count;
        try {
            if (buffer) {
                gfxDevice.copyBuffersToTexture(images as ArrayBufferView[], gfxTexture, regions);
            } else {
                gfxDevice.copyTexImagesToTexture(images as TexImageSource[], gfxTexture, regions);
            }
            return !DEBUG || (gfxDevice.checkTextureUpload?.() ?? true);
        } catch (error) {
            // WebGL 原图上传失败时继续使用原纹理，避免把帧切换到空白区域。
            if (webgl) return false;
            throw error;
        } finally {
            // 提交后不额外持有图片或文字画布。
            images.length = 0;
        }
    }
}
