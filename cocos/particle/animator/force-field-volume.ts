import { JSB } from 'internal:constants';
import { PixelFormat } from '../../asset/assets/asset-enum';
import type { ImageAsset } from '../../asset/assets/image-asset';
import { clamp01, Vec3 } from '../../core';
import { ccwindow } from '../../core/global-exports';
import { BufferTextureCopy, deviceManager, Format, TextureInfo, TextureType, TextureUsageBit } from '../../gfx';

type Pixels = Uint8Array | Uint8ClampedArray;

function readPixels (source: NonNullable<ImageAsset['data']>, width: number, height: number): Pixels | null {
    if (ArrayBuffer.isView(source)) {
        return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    }

    try {
        if (JSB) {
            // Native image pixels reside in an opaque data holder. The JSB device
            // adapter can transfer them to a readable buffer through an RGBA texture.
            const device = deviceManager.gfxDevice;
            if (!device || Math.max(width, height) > device.capabilities.maxTextureSize) return null;
            const usage = TextureUsageBit.TRANSFER_SRC | TextureUsageBit.TRANSFER_DST | TextureUsageBit.SAMPLED;
            const texture = device.createTexture(new TextureInfo(TextureType.TEX2D, usage, Format.RGBA8, width, height));
            try {
                const copy = new BufferTextureCopy();
                copy.texExtent.width = width;
                copy.texExtent.height = height;
                const pixels = new Uint8Array(width * height * 4);
                device.copyTexImagesToTexture([source], texture, [copy]);
                device.copyTextureToBuffers(texture, [pixels], [copy]);
                return pixels;
            } finally {
                texture.destroy();
            }
        }
        const canvas = ccwindow.document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        if (!context) return null;
        context.drawImage(source, 0, 0);
        return context.getImageData(0, 0, width, height).data;
    } catch {
        // The platform may not support readback, or the image may be cross-origin.
        return null;
    }
}

// Preserve an exact zero at neutral gray and both endpoints of the signed range.
function signed (value: number): number {
    return (value - 128) / (value < 128 ? 128 : 127);
}

/**
 * CPU vector volume stored as a horizontal strip of equally sized XY slices.
 * Increasing X, Y, Z move right, down, and to the next slice, respectively.
 * RGB stores the signed vector components. Alpha is ignored.
 */
export class ForceFieldVolume {
    private _source: ImageAsset['data'] = null;
    private _pixels: Pixels | null = null;
    private _width = 0;
    private _height = 0;
    private _depth = 0;
    private _channels = 0;

    /** Cache the readback until the image data or its layout changes. */
    public update (image: ImageAsset | null, depth: number): boolean {
        if (!image || !Number.isInteger(depth) || depth < 1 || image.width % depth !== 0
            || image.width <= 0 || image.height <= 0
            || (image.format !== PixelFormat.RGB888 && image.format !== PixelFormat.RGBA8888)) {
            this._source = null;
            this._pixels = null;
            return false;
        }
        const { data, width, height, format } = image;
        // Both readback paths return RGBA, regardless of the original format.
        const channels = ArrayBuffer.isView(data) && format === PixelFormat.RGB888 ? 3 : 4;
        this._depth = depth;
        if (this._source !== data || this._width !== width || this._height !== height || this._channels !== channels) {
            this._source = data;
            this._width = width;
            this._height = height;
            this._channels = channels;
            const pixels = data && readPixels(data, width, height);
            this._pixels = pixels && pixels.length >= width * height * channels ? pixels : null;
        }
        return !!this._pixels;
    }

    /** Trilinear interpolation at normalized coordinates, clamped to the outermost voxels. */
    public sample (out: Vec3, u: number, v: number, w: number): Vec3 {
        out.set(0, 0, 0);
        const pixels = this._pixels;
        if (!pixels) return out;
        const sliceWidth = this._width / this._depth;
        const x = clamp01(u) * (sliceWidth - 1);
        const y = clamp01(v) * (this._height - 1);
        const z = clamp01(w) * (this._depth - 1);
        const x0 = Math.floor(x);
        const y0 = Math.floor(y);
        const z0 = Math.floor(z);
        const dx = x - x0;
        const dy = y - y0;
        const dz = z - z0;
        for (let k = 0; k <= 1; ++k) {
            const wz = k ? dz : 1 - dz;
            for (let j = 0; j <= 1; ++j) {
                const wyz = wz * (j ? dy : 1 - dy);
                for (let i = 0; i <= 1; ++i) {
                    const weight = wyz * (i ? dx : 1 - dx);
                    // The upper neighbor is outside the volume at the last voxel.
                    if (!weight) continue;
                    const index = ((y0 + j) * this._width + (z0 + k) * sliceWidth + x0 + i) * this._channels;
                    out.x += signed(pixels[index]) * weight;
                    out.y += signed(pixels[index + 1]) * weight;
                    out.z += signed(pixels[index + 2]) * weight;
                }
            }
        }
        return out;
    }
}
