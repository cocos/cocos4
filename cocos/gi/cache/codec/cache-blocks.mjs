// The compressed container keeps the complete original cache payload, including its checksum.
// Each block is stored verbatim or uses an LZ4 byte stream over four byte lanes.
export const compressedSurfaceCacheRevision = 4;
// Large geometry caches can be split at the end of the BVH. Both sections
// use the same bounded blocks. Only the first is transferred for occlusion.
export const splitSurfaceCacheRevision = 5;
const headerBytes = 12;
const splitHeaderBytes = 24;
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

function encodeBlock(source, output, table, chains) {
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
        // Most runs are tiny. Avoid constructing a typed-array view for every token.
        for (let i = literalStart; i < end; ++i) output[written++] = source[i];
        if (match) {
            output[written++] = distance & 255;
            output[written++] = distance >>> 8;
            if (matchCode >= 15) writeLength(matchCode - 15);
        }
    }

    // LZ4 blocks end with at least five literal bytes and the last match starts at least 12 bytes before the end.
    while (position <= source.length - 12) {
        const value = view.getUint32(position, true);
        const hash = Math.imul(value, 0x9e3779b1) >>> 17;
        let candidate = table[hash];
        chains[position & maximumOffset] = Math.min(maximumOffset, position - candidate);
        table[hash] = position;
        // Neighbouring probes often share a ray prefix but diverge at the next hit.
        // Bound the search to four candidates and stop at a long match.
        let best = -1;
        let length = 3;
        for (let k = 0; k < 4 && candidate >= 0 && position - candidate <= maximumOffset; ++k) {
            if (source[position + length] === source[candidate + length] && view.getUint32(candidate, true) === value) {
                let size = 4;
                const end = source.length - 5 - position;
                while (size < end && source[candidate + size] === source[position + size]) ++size;
                if (size > length) {
                    best = candidate;
                    length = size;
                    if (size >= 48) break;
                }
            }
            candidate -= chains[candidate & maximumOffset];
        }
        if (best < 0) {
            // Skip progressively more bytes in literal runs of 32 bytes or longer.
            position += 1 + ((position - literalStart + 32) >>> 6);
            continue;
        }
        while (position > literalStart && best > 0 && source[best - 1] === source[position - 1]) {
            --position;
            --best;
            ++length;
        }
        writeSequence(position, position - best, length);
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
export function compressGeometrySurfaceCachePayload(raw, geometryBytes = 0, geometryChecksum = 0) {
    const input = new Uint8Array(raw);
    if (input.length < 1024) return raw;
    const storage = new ArrayBuffer(input.length);
    const bytes = new Uint8Array(storage);
    const view = new DataView(storage);
    view.setUint32(0, new DataView(raw).getUint32(0, true), true);
    view.setUint32(4, geometryBytes ? splitSurfaceCacheRevision : compressedSurfaceCacheRevision, true);
    view.setUint32(8, input.length, true);
    if (geometryBytes) {
        view.setUint32(12, geometryBytes, true);
        view.setUint32(16, geometryChecksum, true);
    }
    const workSize = Math.min(input.length, blockSize);
    const lanes = new Uint8Array(workSize);
    const encoded = new Uint8Array(workSize + Math.ceil(workSize / 255) + 16);
    // Split the original 256 KiB scratch budget between hash heads and
    // a ring of relative offsets covering the entire LZ4 match window.
    const table = new Int32Array(32768);
    const chains = new Uint16Array(maximumOffset + 1);
    let written = geometryBytes ? splitHeaderBytes : headerBytes;
    for (let offset = 0; offset < input.length;) {
        const end = offset < geometryBytes ? geometryBytes : input.length;
        const block = input.subarray(offset, Math.min(end, offset + blockSize));
        const rearranged = lanes.subarray(0, block.length);
        shuffle(block, rearranged, true);
        const size = encodeBlock(rearranged, encoded, table, chains);
        const smaller = size < block.length;
        const stored = smaller ? encoded.subarray(0, size) : block;
        if (written + 4 + stored.length >= input.length) return raw;
        view.setUint32(written, stored.length, true);
        written += 4;
        bytes.set(stored, written);
        written += stored.length;
        offset += block.length;
        if (offset === geometryBytes) view.setUint32(20, written, true);
    }
    return storage.slice(0, written);
}

export function decompressGeometrySurfaceCachePayload(payload, minimumBytes, maximumBytes, occlusionOnly = false) {
    const view = new DataView(payload);
    if (payload.byteLength <= headerBytes) return null;
    const rawLength = view.getUint32(8, true);
    if (rawLength < minimumBytes || rawLength > maximumBytes || rawLength <= payload.byteLength) return null;
    const split = view.getUint32(4, true) === splitSurfaceCacheRevision;
    const start = split ? splitHeaderBytes : headerBytes;
    if (payload.byteLength <= start) return null;
    const geometryBytes = split ? view.getUint32(12, true) : 0;
    const prefixEnd = split ? view.getUint32(20, true) : 0;
    if (split && (geometryBytes < minimumBytes - 4 || geometryBytes >= rawLength - 4
        || prefixEnd <= start || prefixEnd > payload.byteLength)) return null;
    const prefix = split && occlusionOnly;
    const size = prefix ? geometryBytes : rawLength;
    const bytes = new Uint8Array(payload, 0, prefix ? prefixEnd : payload.byteLength);
    // Validate framing before allocating the declared uncompressed size.
    let read = start;
    for (let offset = 0; offset < size;) {
        if (read + 4 > bytes.length) return null;
        const length = Math.min((offset < geometryBytes ? geometryBytes : size) - offset, blockSize);
        const stored = view.getUint32(read, true);
        read += 4;
        if (!stored || stored > length || read + stored > bytes.length) return null;
        read += stored;
        offset += length;
        if (offset === geometryBytes && read !== prefixEnd) return null;
    }
    if (read !== bytes.length) return null;
    const output = new Uint8Array(size + (prefix ? 4 : 0));
    const lanes = new Uint8Array(Math.min(size, blockSize));
    read = start;
    for (let offset = 0; offset < size;) {
        const length = Math.min((offset < geometryBytes ? geometryBytes : size) - offset, blockSize);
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
        offset += length;
    }
    if (prefix) new DataView(output.buffer).setUint32(size, view.getUint32(16, true), true);
    return output.buffer;
}
