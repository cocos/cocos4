export function bytesOf(array) {
    return new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
}

export function equalBytes(a, b) {
    if (a === b) return true;
    if (!a || !b || a.byteLength !== b.byteLength) return false;
    const left = bytesOf(a);
    const right = bytesOf(b);
    for (let i = 0; i < left.length; ++i) {
        if (left[i] !== right[i]) return false;
    }
    return true;
}
