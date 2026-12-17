// Save the original Float32 bits as little-endian bytes. The base64 string can be
// carried by JsonAsset on platforms that do not provide browser atob/btoa.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const digits = new Int8Array(128).fill(-1);
for (let i = 0; i < alphabet.length; ++i) digits[alphabet.charCodeAt(i)] = i;
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export function encodeProbeFloats (values: Float32Array): string {
    let bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    if (!littleEndian) {
        bytes = new Uint8Array(values.byteLength);
        const view = new DataView(bytes.buffer);
        for (let i = 0; i < values.length; ++i) view.setFloat32(i * 4, values[i], true);
    }

    let encoded = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const bits = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
        encoded += alphabet[bits >>> 18] + alphabet[(bits >>> 12) & 63]
            + (i + 1 < bytes.length ? alphabet[(bits >>> 6) & 63] : '=')
            + (i + 2 < bytes.length ? alphabet[bits & 63] : '=');
    }
    return encoded;
}

export function decodeProbeFloats (encoded: unknown, count: number): Float32Array | null {
    const byteLength = 4 * count;
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0 || typeof encoded !== 'string'
        || encoded.length !== Math.ceil(byteLength / 3) * 4) return null;

    const bytes = new Uint8Array(byteLength);
    let written = 0;
    for (let i = 0; i < encoded.length; i += 4) {
        const remaining = byteLength - written;
        const a = digits[encoded.charCodeAt(i)] ?? -1;
        const b = digits[encoded.charCodeAt(i + 1)] ?? -1;
        const c = remaining > 1 ? digits[encoded.charCodeAt(i + 2)] ?? -1 : 0;
        const d = remaining > 2 ? digits[encoded.charCodeAt(i + 3)] ?? -1 : 0;
        if (a < 0 || b < 0 || c < 0 || d < 0
            || (remaining === 1 && ((b & 15) !== 0 || encoded[i + 2] !== '='))
            || (remaining === 2 && (c & 3) !== 0)
            || (remaining < 3 && encoded[i + 3] !== '=')) return null;
        bytes[written++] = (a << 2) | (b >>> 4);
        if (remaining > 1) bytes[written++] = (b << 4) | (c >>> 2);
        if (remaining > 2) bytes[written++] = (c << 6) | d;
    }

    const values = new Float32Array(littleEndian ? bytes.buffer : new ArrayBuffer(byteLength));
    if (!littleEndian) {
        const view = new DataView(bytes.buffer);
        for (let i = 0; i < count; ++i) values[i] = view.getFloat32(i * 4, true);
    }
    return values.every(Number.isFinite) ? values : null;
}
