import { decodeProbeFloats } from './model-float-storage';

// NPB1. Little-endian words: magic, checksum, ASCII JSON length, padded JSON,
// then one block per weight/fixture in metadata order. JSON keeps the original
// layout, replacing each float vector with its count. No network quantization.
const magic = 0x3142504e;
const schema = 'cocos-neural-probe-models-v2';
const maxHeader = 256 * 1024;
const maxWeights = 128 * 128 * 32;
const maxFixture = 128 * 27;
const maxBytes = 3 * (maxWeights + 3 * maxFixture + 4) * 4 + maxHeader + 12;
const columnCount = 32;
const escapeIndex = 255;

interface BinaryFields<T> {
    format: string;
    models: {
        weights: T;
        validation: { expected: T }[];
    }[];
}

function check (ok: boolean): void {
    if (!ok) throw new Error('Invalid or damaged neural probe binary.');
}

function checksum (words: Uint32Array): number {
    let hash = 0x811c9dc5;
    for (let i = 2; i < words.length; ++i) hash = Math.imul(hash ^ words[i], 0x01000193);
    return hash >>> 0;
}

// Reading never mutates the BufferAsset, even on big-endian hosts.
function swapIfNeeded (words: Uint32Array): Uint32Array {
    if (new Uint8Array(new Uint16Array([1]).buffer)[0]) return words;
    const swapped = new Uint32Array(words.length);
    const view = new DataView(words.buffer);
    for (let i = 0; i < words.length; ++i) swapped[i] = view.getUint32(i * 4, true);
    return swapped;
}

// Compare the literal IEEE 754 words, including signed zeros. Each column
// independently chooses raw storage or a dictionary with a literal escape.
function packColumns (source: Uint32Array, stride: number): Uint32Array {
    const packed = new Uint32Array(source.length + stride);
    const indexWords = Math.ceil(source.length / stride / 4);
    let cursor = 0;
    for (let column = 0; column < stride; ++column) {
        const frequencies = new Map<number, number>();
        for (let i = column; i < source.length; i += stride) {
            frequencies.set(source[i], (frequencies.get(source[i]) ?? 0) + 1);
        }
        const entries = Array.from(frequencies).filter((entry) => entry[1] > 1)
            .sort((a, b) => b[1] - a[1]).slice(0, escapeIndex);
        if (entries.reduce((sum, entry) => sum + entry[1] - 1, 0) <= indexWords) {
            packed[cursor++] = 0;
            for (let i = column; i < source.length; i += stride) packed[cursor++] = source[i];
            continue;
        }
        const indices = new Map<number, number>();
        packed[cursor++] = entries.length;
        for (let i = 0; i < entries.length; ++i) {
            const word = entries[i][0];
            packed[cursor++] = word;
            indices.set(word, i);
        }
        const start = cursor;
        cursor += indexWords;
        for (let i = column, row = 0; i < source.length; i += stride, ++row) {
            const index = indices.get(source[i]) ?? escapeIndex;
            packed[start + (row >>> 2)] |= index << ((row & 3) * 8);
            if (index === escapeIndex) packed[cursor++] = source[i];
        }
    }
    return cursor < source.length ? packed.subarray(0, cursor) : source;
}

type Vector = Float32Array | string | number[];

function asFloats (value: Vector, limit: number): Float32Array {
    if (typeof value === 'string') {
        const count = (value.length * 3 / 4 - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0)) / 4;
        const decoded = count <= limit && decodeProbeFloats(value, count);
        if (!decoded) throw new Error('Invalid neural probe float encoding.');
        return decoded;
    }
    check((value instanceof Float32Array || Array.isArray(value)) && value.length > 0 && value.length <= limit);
    const floats = value instanceof Float32Array ? value : Float32Array.from(value);
    check(floats.every(Number.isFinite));
    return floats;
}

/** Editor and offline converter only. The runtime has no dictionary builder. */
export function encodeProbeBinary (data: BinaryFields<Vector>, compress = true): ArrayBuffer {
    check(data.format === schema || data.format === 'cocos-neural-probe-models-v1');
    const blocks: Uint32Array[] = [];
    let size = 0;
    const store = (value: Vector, limit: number, stride: number): number => {
        const floats = asFloats(value, limit);
        const source = new Uint32Array(floats.buffer, floats.byteOffset, floats.length);
        const block = compress && floats.length % stride === 0 ? packColumns(source, stride) : source;
        blocks.push(block);
        size += block.length + 1;
        // Low bits specify column count, zero for literal data.
        return floats.length * 64 + (block === source ? 0 : stride);
    };
    check(data.models.length > 0 && data.models.length <= 3);
    const models = data.models.map((model) => {
        check(model.validation.length > 0 && model.validation.length <= 3);
        const weights = store(model.weights, maxWeights, columnCount);
        const validation = model.validation.map((item) => ({ ...item, expected: store(item.expected, maxFixture, 1) }));
        return { ...model, weights, validation };
    });
    // ASCII escapes work on mini-game hosts without TextEncoder/TextDecoder.
    const metadata = JSON.stringify({ ...data, format: schema, models });
    const header = metadata.replace(/[^ -~]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
    check(header.length <= maxHeader);
    let cursor = 3 + Math.ceil(header.length / 4);
    const words = new Uint32Array(cursor + size);
    words[0] = magic;
    words[2] = header.length;
    for (let i = 0; i < header.length; ++i) words[3 + (i >>> 2)] |= header.charCodeAt(i) << ((i & 3) * 8);
    for (const block of blocks) {
        words[cursor++] = block.length;
        words.set(block, cursor);
        cursor += block.length;
    }
    words[1] = checksum(words);
    return swapIfNeeded(words).buffer;
}

function unpack (block: Uint32Array, tag: number, limit: number): Float32Array {
    const count = Math.floor(tag / 64);
    const stride = tag & 63;
    check(Number.isSafeInteger(tag) && count > 0 && count <= limit && block.length <= count);
    if (!stride) {
        check(block.length === count);
        return new Float32Array(block.slice().buffer);
    }
    check((stride === columnCount || stride === 1) && count % stride === 0);
    const result = new Uint32Array(count);
    let cursor = 0;
    for (let column = 0; column < stride; ++column) {
        const length = block[cursor++];
        check(length <= escapeIndex);
        if (!length) {
            for (let i = column; i < count; i += stride) result[i] = block[cursor++];
            continue;
        }
        const dictionary = cursor;
        const indices = cursor + length;
        cursor = indices + Math.ceil(count / stride / 4);
        for (let i = column, row = 0; i < count; i += stride, ++row) {
            const index = (block[indices + (row >>> 2)] >>> ((row & 3) * 8)) & 255;
            check(index === escapeIndex || index < length);
            result[i] = block[index === escapeIndex ? cursor++ : dictionary + index];
        }
    }
    check(cursor === block.length);
    return new Float32Array(result.buffer);
}

function readWords (buffer: ArrayBuffer): Uint32Array {
    check(buffer.byteLength >= 12 && buffer.byteLength <= maxBytes && buffer.byteLength % 4 === 0);
    return swapIfNeeded(new Uint32Array(buffer));
}

export function readProbeBinaryHeader (buffer: ArrayBuffer): BinaryFields<number> {
    return parseHeader(readWords(buffer));
}

function parseHeader (words: Uint32Array): BinaryFields<number> {
    const length = words[2];
    check(words[0] === magic && length <= maxHeader && length <= words.byteLength - 12 && words[1] === checksum(words));
    let text = '';
    for (let i = 0; i < length; ++i) text += String.fromCharCode((words[3 + (i >>> 2)] >>> ((i & 3) * 8)) & 255);
    const data = JSON.parse(text) as BinaryFields<number>;
    check(data.format === schema && Array.isArray(data.models) && data.models.length > 0 && data.models.length <= 3);
    return data;
}

/** Structural decoding only. The consumer still validates layout, values and scene compatibility. */
export function decodeProbeBinary (buffer: ArrayBuffer): BinaryFields<Float32Array> {
    const words = readWords(buffer);
    const data = parseHeader(words);
    let cursor = 3 + Math.ceil(words[2] / 4);
    const read = (tag: number, limit: number): Float32Array => {
        const size = words[cursor++];
        check(size > 0 && cursor + size <= words.length);
        const block = words.subarray(cursor, cursor + size);
        cursor += size;
        return unpack(block, tag, limit);
    };
    const models = data.models.map((model) => {
        check(Array.isArray(model.validation) && model.validation.length > 0 && model.validation.length <= 3);
        const weights = read(model.weights, maxWeights);
        const validation = model.validation.map((item) => ({ ...item, expected: read(item.expected, maxFixture) }));
        return { ...model, weights, validation };
    });
    check(cursor === words.length);
    return { ...data, models };
}
