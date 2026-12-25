import type { Vec3 } from '../../../core';
import type { Tetrahedron } from '../../light-probe/delaunay';
import type { ProbeReceiverOccluders } from '../../visibility/exact-probe-visibility';
import type { RuntimeProbeWeights } from '../../visibility/probe-visibility';

const magic = 0x5253504e; // NPSR
const headerSize = 40;
const maxBytes = 8 * 1024 * 1024;
const compressedRevision = 4;
const maximumRecords = 8192;
const maximumProbeCount = 128;
const maximumMaskWords = 48 * 32;

export type ReceiverVisibilityShape = { points: readonly Readonly<Vec3>[] } & (
    { edgeU: Readonly<Vec3>; edgeV: Readonly<Vec3>; normal: Readonly<Vec3> } | { edgeU?: never }
);

export interface BakedReceiverVisibility {
    readonly blockers: number[];
    readonly weights: (RuntimeProbeWeights | null)[];
    readonly resolution: 0 | 32 | 64;
    readonly ids: number[];
    readonly masks: Uint32Array[];
}

export type BakedReceiverLookup = (shape: ReceiverVisibilityShape, topology: readonly Tetrahedron[]) => BakedReceiverVisibility | undefined;

interface ReceiverTable {
    readonly surfaceBias: number;
    readonly geometry: Uint8Array;
    readonly geometryLengths: number[];
    readonly positions: number[];
    readonly topology: number[];
    readonly records: Map<string, BakedReceiverVisibility>;
}

const tables = new WeakMap<ArrayBuffer, ReceiverTable | null>();
const pendingTables = new WeakMap<ArrayBuffer, Promise<ArrayBuffer | undefined>>();
const pointValues = ({ x, y, z }: Readonly<Vec3>): number[] => [x, y, z];

function shapeKey (kind: number, values: readonly number[]): string {
    return `${kind}:${values.join(',')}`;
}

function checksum (bytes: Uint8Array): number {
    let value = 0x811c9dc5;
    for (let i = 0; i < bytes.length; ++i) value = Math.imul(value ^ bytes[i], 0x01000193);
    return value >>> 0;
}

function parseTable (source: ArrayBuffer, temporary = false): ReceiverTable | null {
    if (source.byteLength <= headerSize || source.byteLength > maxBytes) return null;
    const payload = source;
    const view = new DataView(payload);
    const limit = view.byteLength - 4;
    if (view.getUint32(0, true) !== magic || view.getUint32(4, true) !== 1
        || view.getUint32(limit, true) !== checksum(new Uint8Array(payload, 0, limit))) return null;
    const recordCount = view.getUint32(8, true);
    const probeCount = view.getUint32(24, true);
    const cellCount = view.getUint32(28, true);
    const surfaceBias = view.getFloat64(32, true);
    const geometryLengths = [view.getUint32(12, true) * 4, view.getUint32(16, true) * 4, view.getUint32(20, true) * 4];
    const geometryBytes = geometryLengths[0] + geometryLengths[1] + geometryLengths[2];
    if (!recordCount || recordCount > maximumRecords || !probeCount || probeCount > maximumProbeCount || !cellCount
        || !geometryBytes || headerSize + geometryBytes + probeCount * 24 + cellCount * 32 > limit
        || !Number.isFinite(surfaceBias) || surfaceBias <= 0) return null;

    let offset = headerSize + geometryBytes;
    const readDouble = (): number => {
        const value = view.getFloat64(offset, true);
        offset += 8;
        if (!Number.isFinite(value)) throw new RangeError('Receiver cache contains a nonfinite value.');
        return value;
    };
    const readByte = (): number => view.getUint8(offset++);
    const numbers = (count: number): number[] => Array.from({ length: count }, readDouble);
    const positions = numbers(probeCount * 3);
    const topology = Array.from({ length: cellCount * 8 }, () => {
        const value = view.getInt32(offset, true);
        offset += 4;
        return value;
    });
    const records = new Map<string, BakedReceiverVisibility>();
    for (let record = 0; record < recordCount; ++record) {
        const kind = readByte();
        const resolution = readByte();
        const maskCount = readByte();
        const segments = readByte();
        if ((kind !== 1 && kind !== 2) || (kind === 2 && (resolution || maskCount || segments))
            || (resolution !== 0 && resolution !== 32 && resolution !== 64) || (!maskCount !== !resolution)
            || segments > 32 || maskCount * resolution * resolution / 32 > maximumMaskWords) return null;
        const sites = kind === 1 ? 16 : 6;
        const key = shapeKey(kind, numbers(sites * 3 + (kind === 1 ? 9 : 0)));
        if (records.has(key)) return null;
        const blockers = numbers(segments * 4);
        const weights: (RuntimeProbeWeights | null)[] = [];
        for (let site = 0; site < sites; ++site) {
            const count = readByte();
            if (count > 4) return null;
            const indices: number[] = [];
            const values: number[] = [];
            for (let donor = 0; donor < count; ++donor) {
                const index = readByte();
                const value = readDouble();
                if (index >= probeCount || value < 0 || value > 1) return null;
                indices.push(index);
                values.push(value);
            }
            weights.push(count ? { indices, weights: values } : null);
        }
        const ids: number[] = [];
        const masks: Uint32Array[] = [];
        for (let index = 0; index < maskCount; ++index) {
            const id = readByte();
            if (id >= probeCount || ids.includes(id)) return null;
            ids.push(id);
            const words = new Uint32Array(resolution * resolution / 32);
            for (let word = 0; word < words.length; ++word) {
                words[word] = view.getUint32(offset, true);
                offset += 4;
            }
            masks.push(words);
        }
        if (ids.length && weights.some((site) => site?.indices.some((id) => !ids.includes(id)))) return null;
        records.set(key, { blockers, weights, resolution, ids, masks });
    }
    if (offset !== limit) return null;
    const geometry = new Uint8Array(payload, headerSize, geometryBytes);
    // The records already own their weights and masks. One view into the
    // temporary decode would otherwise keep a second copy of every mask alive.
    return { surfaceBias, geometry: temporary ? geometry.slice() : geometry, geometryLengths, positions, topology, records };
}

/** Return the asset key, never the temporary decompressed payload. */
export async function prepareReceiverVisibilityCache (
    source: ArrayBuffer,
    decompress: (source: ArrayBuffer) => Promise<ArrayBuffer | undefined>,
): Promise<ArrayBuffer | undefined> {
    if (!source || source.byteLength < 12 || source.byteLength > maxBytes) return undefined;
    const header = new DataView(source);
    if (header.getUint32(0, true) !== magic) return undefined;
    if (header.getUint32(4, true) !== compressedRevision) return source;
    if (tables.has(source)) return tables.get(source) ? source : undefined;
    let decoded = pendingTables.get(source);
    if (!decoded) {
        decoded = decompress(source).then((bytes) => {
            if (!bytes) return undefined;
            const table = parseTable(bytes, true);
            tables.set(source, table);
            return table ? source : undefined;
        }).catch(() => undefined);
        pendingTables.set(source, decoded);
        // A superseded volume can close its Worker while the decode is in flight.
        // Keep only successful parses. Failed transfers may be retried.
        try {
            return await decoded;
        } finally {
            pendingTables.delete(source);
        }
    }
    return decoded;
}

/** Match the live packed occluders, world probe ordering, and exact interpolation topology before enabling authored data. */
export function readReceiverVisibilityCache (
    source: ArrayBuffer | undefined,
    positions: readonly Readonly<Vec3>[],
    geometry: ProbeReceiverOccluders,
): BakedReceiverLookup | undefined {
    if (!source) return undefined;
    let table = tables.get(source);
    if (table === undefined) {
        try {
            table = parseTable(source);
        } catch {
            table = null;
        }
        tables.set(source, table);
    }
    if (!table || table.surfaceBias !== geometry.surfaceBias) return undefined;
    const { positions: expectedPositions } = table;
    if (positions.length * 3 !== expectedPositions.length || !positions.every(({ x, y, z }, i) => (
        x === expectedPositions[i * 3] && y === expectedPositions[i * 3 + 1] && z === expectedPositions[i * 3 + 2]
    ))) return undefined;
    let offset = 0;
    for (const [index, array] of [geometry.bounds, geometry.links, geometry.triangles].entries()) {
        if (array.byteLength !== table.geometryLengths[index]) return undefined;
        const actual = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
        for (let i = 0; i < actual.length; ++i) if (actual[i] !== table.geometry[offset++]) return undefined;
    }
    if (offset !== table.geometry.length) return undefined;
    const { topology: expected, records } = table;
    const checked = new WeakMap<readonly Tetrahedron[], boolean>();
    return (shape, topology) => {
        let matches = checked.get(topology);
        if (matches === undefined) {
            matches = topology.length * 8 === expected.length && topology.every(({ vertex0, vertex1, vertex2, vertex3, neighbours }, i) => (
                neighbours.length === 4 && [vertex0, vertex1, vertex2, vertex3, ...neighbours].every((value, j) => value === expected[i * 8 + j])
            ));
            checked.set(topology, matches);
        }
        if (!matches) return undefined;
        const points: number[] = [];
        for (const point of shape.points) points.push(point.x, point.y, point.z);
        const planar = shape.edgeU !== undefined;
        if (planar) points.push(...pointValues(shape.edgeU), ...pointValues(shape.edgeV), ...pointValues(shape.normal));
        return records.get(shapeKey(planar ? 1 : 2, points));
    };
}
