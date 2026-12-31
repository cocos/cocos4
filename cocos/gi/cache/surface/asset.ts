import type { BufferAsset } from '../../../asset/assets/buffer-asset';

/** Never transfer the asset's backing store. Model-only occlusion needs just the BVH. */
export function copySurfaceCacheBytes (asset: BufferAsset | null, occlusionOnly = false): ArrayBuffer | undefined {
    if (!asset?.validate()) return undefined;
    return copySurfacePayload(asset.buffer(), occlusionOnly);
}

export function copySurfacePayload (source: ArrayBuffer, occlusionOnly = false): ArrayBuffer | undefined {
    if (occlusionOnly && source.byteLength >= 24) {
        const header = new DataView(source);
        // NPSC v5 stores the independently checksummed BVH before the path blocks.
        if (header.getUint32(0, true) === 0x4353504e && header.getUint32(4, true) === 5) {
            const end = header.getUint32(20, true);
            return end > 24 && end <= source.byteLength ? source.slice(0, end) : undefined;
        }
    }
    return source.slice(0);
}
