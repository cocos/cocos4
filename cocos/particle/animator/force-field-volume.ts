import { PixelFormat } from '../../asset/assets/asset-enum';
import type { ImageAsset } from '../../asset/assets/image-asset';
import { ImagePixelReader, ImagePixels } from '../../asset/assets/image-pixels';
import { clamp01, isValid, Vec3 } from '../../core';

interface IVolumeImage {
    source: NonNullable<ImageAsset['data']>;
    width: number;
    height: number;
    format: PixelFormat;
    pixels: ImagePixels | null;
    retryAt: number;
}

// A readback belongs to the image. Each particle system can interpret its slices differently.
const volumeImages = new WeakMap<ImageAsset, IVolumeImage>();
const READ_RETRY_MS = 250;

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
    private _pixels: ImagePixels | null = null;
    private _width = 0;
    private _height = 0;
    private _depth = 0;

    /** Share the readback across systems and bounding-box simulations using the same image. */
    public update (image: ImageAsset | null, depth: number): boolean {
        this._pixels = null;
        if (!image) return false;
        if (!isValid(image, true)) {
            volumeImages.delete(image);
            return false;
        }
        const { data, width, height, format } = image;
        if (!data || width <= 0 || height <= 0 || (format !== PixelFormat.RGB888 && format !== PixelFormat.RGBA8888)) {
            volumeImages.delete(image);
            return false;
        }
        if (!Number.isInteger(depth) || depth < 1 || width % depth !== 0) return false;

        let cached = volumeImages.get(image);
        if (!cached || cached.source !== data || cached.width !== width || cached.height !== height || cached.format !== format) {
            cached = { source: data, width, height, format, pixels: null, retryAt: 0 };
            volumeImages.set(image, cached);
        }
        if (!cached.pixels) {
            // Throttle failed GPU/Canvas reads across all callers, even during multiple simulation steps per frame.
            if (performance.now() < cached.retryAt) return false;
            cached.pixels = new ImagePixelReader().read(image);
            if (!cached.pixels) {
                cached.retryAt = performance.now() + READ_RETRY_MS;
                return false;
            }
        }
        this._pixels = cached.pixels;
        this._width = width;
        this._height = height;
        this._depth = depth;
        return true;
    }

    /** Trilinear interpolation at normalized coordinates, clamped to the outermost voxels. */
    public sample (out: Vec3, u: number, v: number, w: number): Vec3 {
        out.set(0, 0, 0);
        if (!this._pixels) return out;
        const { data: pixels, format } = this._pixels;
        const channels = format === PixelFormat.RGB888 ? 3 : 4;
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
                    const index = ((y0 + j) * this._width + (z0 + k) * sliceWidth + x0 + i) * channels;
                    out.x += signed(pixels[index]) * weight;
                    out.y += signed(pixels[index + 1]) * weight;
                    out.z += signed(pixels[index + 2]) * weight;
                }
            }
        }
        return out;
    }
}
