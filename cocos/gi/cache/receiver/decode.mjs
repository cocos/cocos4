import { compressedSurfaceCacheRevision, decompressGeometrySurfaceCachePayload } from '../codec/cache-blocks.mjs';

/** Only unpack the envelope here. Layout and probe order are checked on the receiving side. */
export function decodeReceiverCache(source) {
    const maximumBytes = 8 * 1024 * 1024;
    let payload;
    if (source instanceof ArrayBuffer && source.byteLength >= 12 && source.byteLength <= maximumBytes) {
        const header = new DataView(source);
        if (header.getUint32(0, true) === 0x5253504e && header.getUint32(4, true) === compressedSurfaceCacheRevision) {
            payload = decompressGeometrySurfaceCachePayload(source, 44, maximumBytes) ?? undefined;
        }
    }
    return payload;
}
