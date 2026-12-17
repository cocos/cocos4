// The compressed container keeps the complete original cache payload, including its checksum.
// Each block is stored verbatim or uses an LZ4 byte stream over four byte lanes.
export const compressedSurfaceCacheRevision = 4;
const headerBytes = 12;
const blockSize = 256 * 1024;
const maximumOffset = 0xffff;

function shuffle(source, target, encode) {
    let position = 0;
    for (let lane = 0; lane < 4; ++lane) {
        for (let i = lane; i < source.length; i += 4) {
            if (encode) target[position++] = source[i];
            else target[i] = source[position++];
        }
    }
}

function encodeBlock(source, output, table) {
    const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
    table.fill(-1);
    let written = 0;
    let literalStart = 0;
    let position = 0;

    function writeLength(remaining) {
        while (remaining >= 255) {
            output[written++] = 255;
            remaining -= 255;
        }
        output[written++] = remaining;
    }

    function writeSequence(end, distance, match) {
        const literals = end - literalStart;
        const matchCode = match ? match - 4 : 0;
        output[written++] = (Math.min(literals, 15) << 4) | Math.min(matchCode, 15);
        if (literals >= 15) writeLength(literals - 15);
        output.set(source.subarray(literalStart, end), written);
        written += literals;
        if (match) {
            output[written++] = distance & 255;
            output[written++] = distance >>> 8;
            if (matchCode >= 15) writeLength(matchCode - 15);
        }
    }

    // LZ4 blocks end with at least five literal bytes and the last match starts at least 12 bytes before the end.
    while (position <= source.length - 12) {
        const value = view.getUint32(position, true);
        const hash = Math.imul(value, 0x9e3779b1) >>> 16;
        const candidate = table[hash];
        table[hash] = position;
        if (candidate < 0 || position - candidate > maximumOffset || value !== view.getUint32(candidate, true)) {
            ++position;
            continue;
        }
        let length = 4;
        while (position + length < source.length - 5 && source[candidate + length] === source[position + length]) ++length;
        writeSequence(position, position - candidate, length);
        position += length;
        literalStart = position;
    }
    writeSequence(source.length, 0, 0);
    return written;
}

function decodeBlock(source, target) {
    let read = 0;
    let written = 0;
    while (read < source.length) {
        const token = source[read++];
        let literals = token >>> 4;
        if (literals === 15) {
            let extra;
            do {
                if (read >= source.length) return false;
                extra = source[read++];
                literals += extra;
            } while (extra === 255);
        }
        if (read + literals > source.length || written + literals > target.length) return false;
        target.set(source.subarray(read, read + literals), written);
        read += literals;
        written += literals;
        if (read === source.length) return written === target.length;
        if (read + 2 > source.length) return false;
        const distance = source[read] | (source[read + 1] << 8);
        read += 2;
        let match = token & 15;
        if (match === 15) {
            let extra;
            do {
                if (read >= source.length) return false;
                extra = source[read++];
                match += extra;
            } while (extra === 255);
        }
        match += 4;
        if (!distance || distance > written || written + match > target.length) return false;
        // A match can extend past its source distance.
        const from = written - distance;
        for (let i = 0; i < match; ++i) target[written + i] = target[from + i];
        written += match;
    }
    return false;
}

/** Repack a raw cache when compression saves space, otherwise preserve it verbatim. */
export function compressGeometrySurfaceCachePayload(raw) {
    const input = new Uint8Array(raw);
    if (input.length < 1024) return raw;
    const storage = new ArrayBuffer(input.length);
    const bytes = new Uint8Array(storage);
    const view = new DataView(storage);
    view.setUint32(0, new DataView(raw).getUint32(0, true), true);
    view.setUint32(4, compressedSurfaceCacheRevision, true);
    view.setUint32(8, input.length, true);
    const workSize = Math.min(input.length, blockSize);
    const lanes = new Uint8Array(workSize);
    const encoded = new Uint8Array(workSize + Math.ceil(workSize / 255) + 16);
    const table = new Int32Array(65536);
    let written = headerBytes;
    for (let offset = 0; offset < input.length; offset += blockSize) {
        const block = input.subarray(offset, offset + blockSize);
        const rearranged = lanes.subarray(0, block.length);
        shuffle(block, rearranged, true);
        const size = encodeBlock(rearranged, encoded, table);
        const smaller = size < block.length;
        const stored = smaller ? encoded.subarray(0, size) : block;
        if (written + 4 + stored.length >= input.length) return raw;
        view.setUint32(written, stored.length, true);
        written += 4;
        bytes.set(stored, written);
        written += stored.length;
    }
    return storage.slice(0, written);
}

export function decompressGeometrySurfaceCachePayload(payload, minimumBytes, maximumBytes) {
    const view = new DataView(payload);
    if (payload.byteLength <= headerBytes) return null;
    const rawLength = view.getUint32(8, true);
    if (rawLength < minimumBytes || rawLength > maximumBytes || rawLength <= payload.byteLength) return null;
    const bytes = new Uint8Array(payload);
    // Validate framing before allocating the declared uncompressed size.
    let read = headerBytes;
    for (let offset = 0; offset < rawLength; offset += blockSize) {
        if (read + 4 > bytes.length) return null;
        const length = Math.min(rawLength - offset, blockSize);
        const stored = view.getUint32(read, true);
        read += 4;
        if (!stored || stored > length || read + stored > bytes.length) return null;
        read += stored;
    }
    if (read !== bytes.length) return null;
    const output = new Uint8Array(rawLength);
    const lanes = new Uint8Array(Math.min(rawLength, blockSize));
    read = headerBytes;
    for (let offset = 0; offset < rawLength; offset += blockSize) {
        const length = Math.min(rawLength - offset, blockSize);
        const stored = view.getUint32(read, true);
        read += 4;
        const input = bytes.subarray(read, read + stored);
        if (stored === length) {
            output.set(input, offset);
        } else {
            const rearranged = lanes.subarray(0, length);
            if (!decodeBlock(input, rearranged)) return null;
            shuffle(rearranged, output.subarray(offset, offset + length), false);
        }
        read += stored;
    }
    return output.buffer;
}
