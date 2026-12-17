import { compressedSurfaceCacheRevision, splitSurfaceCacheRevision, compressGeometrySurfaceCachePayload,
    decompressGeometrySurfaceCachePayload } from './geometry-surface-cache-compression.mjs';

/** Exact, versioned static ray paths for a single captured scene. Bump the
 * revision when the proxy, sampling directions, bias or path layout changes. */
const magic = 0x4353504e; // NPSC
const revision = 3;
const headerBytes = 80;
const maximumEntries = 16384;
const maximumPathBytes = 32 * 1024 * 1024;
const maximumFileBytes = 32 * 1024 * 1024;
const defaultFileBytes = 8 * 1024 * 1024;
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const probePath = 0;
const planarPath = 1;
const planarBounceLimit = 2;

// Planar surface refinement is an auxiliary solver. Keep its old cost cap while
// allowing one-bounce scenes to exclude all higher-order contributions.
export function planarBounceCount(maximumBounces) {
    return Math.min(maximumBounces, planarBounceLimit);
}

export function checkedProbeBounceCount(count = defaultProbeBounceCount) {
    if (!Number.isInteger(count) || count < 1 || count > 4) throw new RangeError('Invalid diffuse probe bounce count.');
    return count;
}
export const defaultProbeRayCount = 96;
export const defaultProbeBounceCount = 3;
export const boxReceiverRayCount = 256;
export const coarsePlanarRayCount = 32;

function sceneArrays(snapshot) {
    return [snapshot.positions, snapshot.albedos, snapshot.twoSided];
}

function validScene(snapshot) {
    const { positions, albedos, twoSided, lightDomain } = snapshot ?? {};
    const count = positions?.length / 9;
    return positions instanceof Float32Array && Number.isInteger(count) && count > 0
        && albedos instanceof Float32Array && albedos.length === count * 3
        && (twoSided === undefined || (twoSided instanceof Uint8Array && twoSided.length === count))
        && lightDomain?.min?.length === 3 && lightDomain?.max?.length === 3
        && Array.from(lightDomain.min).every((min, axis) => Number.isFinite(min)
            && Number.isFinite(lightDomain.max[axis]) && min < lightDomain.max[axis]);
}

function bytesOf(array) {
    return new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
}

function equalBytes(a, b) {
    if (a === b) return true;
    if (a?.byteLength !== b?.byteLength) return false;
    const left = bytesOf(a);
    const right = bytesOf(b);
    for (let i = 0; i < left.length; ++i) {
        if (left[i] !== right[i]) return false;
    }
    return true;
}

function exactNumberKey(value) {
    return Object.is(value, -0) ? '-0' : String(value);
}

function pathKey(kind, site, rays, bounces) {
    return `${kind}:${rays}:${bounces}:${Array.from(site, exactNumberKey).join(',')}`;
}

function validPathSettings(kind, rays, bounces) {
    if (kind === probePath) return rays >= 12 && rays <= 512 && bounces >= 1 && bounces <= 4;
    return kind === planarPath && (rays === 32 || rays === 64 || rays === 96) && bounces >= 1 && bounces <= planarBounceLimit;
}

/** Store the selected triangle for each recorded ray step. Replaying a
 * single intersection with the original routine preserves Float64 distances
 * and positions without traversing the BVH. */
class SurfaceRayTrace {
    constructor(proxy, triangleBytes, packed) {
        this.proxy = proxy;
        this.triangleBytes = triangleBytes;
        this.stride = triangleBytes + 2;
        this.packed = packed ? new DataView(packed.buffer, packed.byteOffset, packed.byteLength) : undefined;
        this.index = 0;
        this.fallbackRay = -1;
        this.records = packed ? undefined : [];
    }

    cast(point, direction, ray) {
        if (!this.packed || this.fallbackRay === ray) return this.proxy.firstSurfaceHit(point, direction);
        // Discard any tail left by an unusable cached step in the last ray.
        while (this.index < this.packed.byteLength && this.packed.getUint16(this.index, true) < ray) this.index += this.stride;
        if (this.index === this.packed.byteLength || this.packed.getUint16(this.index, true) !== ray) return null;
        const triangleOffset = this.index + 2;
        const triangle = this.triangleBytes === 2 ? this.packed.getUint16(triangleOffset, true)
            : this.packed.getUint32(triangleOffset, true);
        this.index += this.stride;
        const hit = this.proxy.replaySurfaceHit(point, direction, triangle);
        if (hit?.albedo) return hit;
        this.fallbackRay = ray;
        return this.proxy.firstSurfaceHit(point, direction);
    }

    record(ray, { triangle }) {
        this.records?.push(ray, triangle);
    }

    finish() {
        if (!this.records) return undefined;
        const packed = new Uint8Array(this.records.length / 2 * this.stride);
        const view = new DataView(packed.buffer);
        for (let i = 0, offset = 0; i < this.records.length; i += 2, offset += this.stride) {
            view.setUint16(offset, this.records[i], true);
            if (this.triangleBytes === 2) view.setUint16(offset + 2, this.records[i + 1], true);
            else view.setUint32(offset + 2, this.records[i + 1], true);
        }
        return packed;
    }
}

function keepsPath(role, kind, rays) {
    if (role === 'all') return true;
    if (kind === probePath) {
        return role === 'box' ? rays === boxReceiverRayCount
            : (role === 'main' || role === 'geometry') && rays === defaultProbeRayCount;
    }
    return role === 'fine' || ((role === 'coarse' || role === 'geometry') && rays === coarsePlanarRayCount);
}

// Worker sessions only need site -> path. Keep the decoded records in one
// byte array and index their offsets, not one JS object and string per site.
// The immutable table is at most half full. A collision must match every
// Float64 coordinate (including signed zero) before a path can be reused.
const hashCoordinate = new Float64Array(1);
const hashWords = new Uint32Array(hashCoordinate.buffer);
class RuntimePaths {
    constructor(bytes, capacity, stride) {
        this.bytes = bytes;
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.slots = new Uint32Array(1 << Math.ceil(Math.log2(Math.max(2, capacity * 2))));
        this.stride = stride;
        this.size = 0;
        this.pathBytes = 0;
    }

    slot(kind, site, rays, bounces) {
        const header = (rays << 16) | (bounces << 8) | kind;
        let hash = header;
        for (let i = 0; i < site.length; ++i) {
            hashCoordinate[0] = site[i];
            hash = Math.imul(Math.imul(hash ^ hashWords[0], 16777619) ^ hashWords[1], 16777619);
        }
        const mask = this.slots.length - 1;
        let index = (hash ^ (hash >>> 16)) & mask;
        while (this.slots[index]) {
            const offset = this.slots[index] - 1;
            if (this.view.getUint32(offset, true) === header) {
                let i = 0;
                while (i < site.length && Object.is(this.view.getFloat64(offset + 8 + i * 8, true), site[i])) ++i;
                if (i === site.length) break;
            }
            index = (index + 1) & mask;
        }
        return index;
    }

    get(kind, site, rays, bounces) {
        if (site.length !== (kind === probePath ? 3 : 6) || !Number.isInteger(rays) || !Number.isInteger(bounces)
            || !validPathSettings(kind, rays, bounces)) return;
        const offset = this.slots[this.slot(kind, site, rays, bounces)] - 1;
        if (offset < 0) return;
        const start = offset + 8 + site.length * 8;
        return this.bytes.subarray(start, start + this.view.getUint32(offset + 4, true) * this.stride);
    }

    insert(kind, site, rays, bounces, offset, length) {
        const index = this.slot(kind, site, rays, bounces);
        if (this.slots[index]) return false;
        this.slots[index] = offset + 1;
        ++this.size;
        this.pathBytes += length;
        return true;
    }

    // Narrow only after validating the entire input, including records that
    // belong to other solvers. Copy the kept records to release the large buffer.
    project(starts, count, byteLength) {
        if (!starts || count === this.size) return this;
        const subset = new RuntimePaths(new Uint8Array(byteLength), count, this.stride);
        const site = [];
        let cursor = 0;
        for (let i = 0; i < count; ++i) {
            const start = starts[i];
            const kind = this.view.getUint8(start);
            const length = this.view.getUint32(start + 4, true) * this.stride;
            site.length = kind === planarPath ? 6 : 3;
            for (let j = 0; j < site.length; ++j) site[j] = this.view.getFloat64(start + 8 + j * 8, true);
            const size = 8 + site.length * 8 + length;
            subset.bytes.set(this.bytes.subarray(start, start + size), cursor);
            subset.insert(kind, site, this.view.getUint16(start + 2, true), this.view.getUint8(start + 1), cursor, length);
            cursor += size;
        }
        return subset;
    }
}

class GeometrySurfaceCache {
    constructor(snapshot, workerOwned = false) {
        const { positions, albedos, twoSided, lightDomain: { min, max } } = snapshot;
        // A runtime Worker already owns an immutable snapshot for its proxy.
        // Authoring caches still need independent copies for invalidation.
        this.snapshot = workerOwned ? snapshot : {
            positions: positions.slice(),
            albedos: albedos.slice(),
            twoSided: twoSided?.slice(),
            lightDomain: { min: Array.from(min), max: Array.from(max) },
        };
        this.triangleBytes = positions.length / 9 <= 65536 ? 2 : 4;
        this.recordBytes = this.triangleBytes + 2;
        this.hierarchy = null;
        this.entries = new Map();
        this.runtimePaths = null;
        this.pathBytes = 0;
        this.bvhHits = 0;
        this.probeHits = 0;
        this.planarHits = 0;
    }

    matchesSnapshot(snapshot) {
        if (!validScene(snapshot)) return false;
        const { min, max } = this.snapshot.lightDomain;
        if (!min.every((value, axis) => Object.is(value, snapshot.lightDomain.min[axis]))
            || !max.every((value, axis) => Object.is(value, snapshot.lightDomain.max[axis]))) return false;
        const arrays = sceneArrays(this.snapshot);
        return sceneArrays(snapshot).every((array, index) => equalBytes(array, arrays[index]));
    }

    trace(proxy, packed) {
        return new SurfaceRayTrace(proxy, this.triangleBytes, packed);
    }

    findProbe(site, rays, bounces) {
        const paths = this.runtimePaths?.get(probePath, site, rays, bounces)
            ?? this.entries.get(pathKey(probePath, site, rays, bounces))?.paths;
        if (paths) ++this.probeHits;
        return paths;
    }

    rememberProbe(site, rays, bounces, paths) {
        this.rememberPath(probePath, site, rays, bounces, paths);
    }

    findPlanar(site, rays, bounces = planarBounceLimit) {
        const paths = this.runtimePaths?.get(planarPath, site, rays, bounces)
            ?? this.entries.get(pathKey(planarPath, site, rays, bounces))?.paths;
        if (paths) ++this.planarHits;
        return paths;
    }

    rememberPlanar(site, rays, paths, bounces = planarBounceLimit) {
        this.rememberPath(planarPath, site, rays, bounces, paths);
    }

    rememberPath(kind, site, rays, bounces, paths) {
        const key = pathKey(kind, site, rays, bounces);
        if (this.entries.has(key) || this.runtimePaths?.get(kind, site, rays, bounces)
            || this.entries.size + (this.runtimePaths?.size ?? 0) >= maximumEntries
            || this.pathBytes + paths.byteLength > maximumPathBytes) return;
        this.entries.set(key, { kind, site: Array.from(site), rays, bounces, paths });
        this.pathBytes += paths.byteLength;
    }

    discardPaths() {
        this.runtimePaths = null;
        this.entries.clear();
        this.pathBytes = 0;
    }

    retainLayout(positions, sites, fineRayCount, maximumBounces = defaultProbeBounceCount) {
        const keys = new Set();
        const collect = (points, kind, rays, bounces) => {
            for (const point of points) keys.add(pathKey(kind, point, rays, bounces));
        };
        collect(positions, probePath, defaultProbeRayCount, maximumBounces);
        collect(sites.boxes, probePath, boxReceiverRayCount, maximumBounces);
        collect(sites.coarse, planarPath, coarsePlanarRayCount, planarBounceCount(maximumBounces));
        collect(sites.fine, planarPath, fineRayCount, planarBounceCount(maximumBounces));
        for (const [key, { paths }] of this.entries) {
            if (keys.has(key)) continue;
            this.pathBytes -= paths.byteLength;
            this.entries.delete(key);
        }
    }

    get statistics() {
        return {
            bvhHits: this.bvhHits,
            probeHits: this.probeHits,
            planarHits: this.planarHits,
            entryCount: this.entries.size + (this.runtimePaths?.size ?? 0),
            pathBytes: this.pathBytes,
        };
    }
}

export function createGeometrySurfaceCache(snapshot) {
    if (!validScene(snapshot) || sceneArrays(snapshot).reduce((sum, array) => sum + (array?.byteLength ?? 0), 0)
        > maximumFileBytes - headerBytes - 4) return null;
    return new GeometrySurfaceCache(snapshot);
}

function checksum(bytes) {
    // A checksum detects damaged cache data. Scene identity is checked byte for byte.
    let a = 0xffff;
    let b = 0xffff;
    for (let begin = 0; begin < bytes.length;) {
        const end = Math.min(begin + 4096, bytes.length);
        for (; begin < end; ++begin) {
            a += bytes[begin];
            b += a;
        }
        a %= 65521;
        b %= 65521;
    }
    return ((b << 16) | a) >>> 0;
}

function validRayTrace(view, offset, end, rays, bounces, triangleBytes, triangleCount) {
    const stride = triangleBytes + 2;
    let previousRay = -1;
    let bounceCount = 0;
    for (; offset < end; offset += stride) {
        const ray = view.getUint16(offset, true);
        if (ray < previousRay || ray >= rays) return false;
        if (ray !== previousRay) bounceCount = 0;
        if (++bounceCount > bounces) return false;
        previousRay = ray;
        const triangle = triangleBytes === 2 ? view.getUint16(offset + 2, true) : view.getUint32(offset + 2, true);
        if (triangle >= triangleCount) return false;
    }
    return true;
}

export function encodeGeometrySurfaceCache(cache, maximumBytes = defaultFileBytes) {
    if (!cache?.hierarchy || !Number.isInteger(maximumBytes) || maximumBytes < headerBytes + 4
        || maximumBytes > maximumFileBytes || !littleEndian) return null;
    const { snapshot, hierarchy } = cache;
    const scene = sceneArrays(snapshot);
    const arrays = [...scene, hierarchy.order, hierarchy.bounds, hierarchy.links];
    const fixedBytes = headerBytes + arrays.reduce((sum, array) => sum + (array?.byteLength ?? 0), 0);
    if (fixedBytes + 4 > maximumBytes) return null;
    const storage = new ArrayBuffer(maximumBytes);
    const bytes = new Uint8Array(storage);
    const view = new DataView(storage);
    view.setUint32(0, magic, true);
    view.setUint32(4, revision, true);
    scene.forEach((array, index) => view.setUint32(8 + 4 * index, array?.length ?? 0, true));
    view.setUint32(20, hierarchy.order.length, true);
    view.setUint32(24, hierarchy.links.length / 4, true);
    const { min, max } = snapshot.lightDomain;
    [...min, ...max].forEach((value, index) => view.setFloat64(32 + 8 * index, value, true));
    let offset = headerBytes;
    for (const array of arrays) {
        if (!array) continue;
        bytes.set(bytesOf(array), offset);
        offset += array.byteLength;
    }
    const limit = maximumBytes - 4;
    let count = 0;
    for (const { kind, site, rays, bounces, paths } of cache.entries.values()) {
        if (offset + 8 + site.length * 8 + paths.byteLength > limit) break;
        view.setUint8(offset, kind);
        view.setUint8(offset + 1, bounces);
        view.setUint16(offset + 2, rays, true);
        view.setUint32(offset + 4, paths.byteLength / cache.recordBytes, true);
        offset += 8;
        for (const value of site) {
            view.setFloat64(offset, value, true);
            offset += 8;
        }
        bytes.set(paths, offset);
        offset += paths.byteLength;
        ++count;
    }
    view.setUint32(28, count, true);
    view.setUint32(offset, checksum(bytes.subarray(0, offset)), true);
    // A standalone visibility job never reads surface transport. Keep the
    // smaller legacy container for tiny payloads and BVH-only assets.
    const split = offset - fixedBytes >= 256 * 1024;
    return compressGeometrySurfaceCachePayload(storage.slice(0, offset + 4),
        split ? fixedBytes : 0, split ? checksum(bytes.subarray(0, fixedBytes)) : 0);
}

export function decodeGeometrySurfaceCache(payload, snapshot, { occlusionOnly = false, runtimePaths } = {}) {
    if (!littleEndian || !(payload instanceof ArrayBuffer) || !validScene(snapshot)
        || payload.byteLength < 8 || payload.byteLength > maximumFileBytes) return null;
    const wrapper = new DataView(payload);
    if (wrapper.getUint32(0, true) !== magic) return null;
    const version = wrapper.getUint32(4, true);
    if (version === compressedSurfaceCacheRevision || version === splitSurfaceCacheRevision) {
        payload = decompressGeometrySurfaceCachePayload(payload, headerBytes + 4, maximumFileBytes, occlusionOnly);
    }
    if (!payload || payload.byteLength < headerBytes + 4) return null;
    const view = new DataView(payload);
    const bytes = new Uint8Array(payload);
    const limit = payload.byteLength - 4;
    if (view.getUint32(0, true) !== magic || view.getUint32(4, true) !== revision) return null;
    const scene = sceneArrays(snapshot);
    const albedos = snapshot.albedos;
    const validCount = view.getUint32(20, true);
    const nodeCount = view.getUint32(24, true);
    const entries = view.getUint32(28, true);
    if (!validCount || validCount > snapshot.positions.length / 9 || !nodeCount || nodeCount > 2 * validCount - 1
        || entries > maximumEntries) return null;
    const { min, max } = snapshot.lightDomain;
    if (![...min, ...max].every((value, index) => Object.is(value, view.getFloat64(32 + 8 * index, true)))) return null;
    let offset = headerBytes;
    for (let axis = 0; axis < scene.length; ++axis) {
        const array = scene[axis];
        if ((array?.length ?? 0) !== view.getUint32(8 + 4 * axis, true)) return null;
        if (!array) continue;
        const size = array.byteLength;
        if (offset + size > limit) return null;
        if (!(occlusionOnly && array === albedos) && !equalBytes(bytes.subarray(offset, offset + size), array)) return null;
        offset += size;
    }
    const endOfGeometry = offset + (validCount + nodeCount * 10) * 4;
    if (endOfGeometry > limit || (version === splitSurfaceCacheRevision && endOfGeometry !== wrapper.getUint32(12, true))
        || view.getUint32(limit, true) !== checksum(bytes.subarray(0, limit))) return null;

    function readArray(type, length) {
        const end = offset + length * 4;
        const array = new type(payload.slice(offset, end));
        offset = end;
        return array;
    }

    const cache = new GeometrySurfaceCache(snapshot, !!runtimePaths);
    cache.hierarchy = { order: readArray(Uint32Array, validCount), bounds: readArray(Float32Array, nodeCount * 6),
        links: readArray(Int32Array, nodeCount * 4) };
    // Occlusion uses only the hierarchy. Do not retain reflection paths across a material change.
    if (occlusionOnly) return cache;
    // Decompression returns a private buffer. Legacy uncompressed files
    // may still belong to the caller, so they cannot be borrowed.
    const packed = runtimePaths && payload !== wrapper.buffer ? bytes.subarray(offset, limit) : bytes.slice(offset, limit);
    const packedOffset = offset;
    const triangleCount = snapshot.positions.length / 9;
    const index = runtimePaths && new RuntimePaths(packed, entries, cache.recordBytes);
    const selected = index && runtimePaths !== 'all' ? new Uint32Array(entries) : null;
    let selectedCount = 0;
    let selectedBytes = 0;
    const site = [];
    for (let i = 0; i < entries; ++i) {
        if (offset + 8 > limit) return null;
        const start = offset - packedOffset;
        const kind = view.getUint8(offset);
        const bounces = view.getUint8(offset + 1);
        const rays = view.getUint16(offset + 2, true);
        const records = view.getUint32(offset + 4, true);
        const length = records * cache.recordBytes;
        const siteSize = kind === planarPath ? 6 : 3;
        offset += 8;
        if (!validPathSettings(kind, rays, bounces) || records > rays * bounces
            || (index?.pathBytes ?? cache.pathBytes) + length > maximumPathBytes || offset + siteSize * 8 + length > limit) return null;
        site.length = siteSize;
        for (let coordinate = 0; coordinate < siteSize; ++coordinate) {
            const value = view.getFloat64(offset, true);
            if (!Number.isFinite(value)) return null;
            site[coordinate] = value;
            offset += 8;
        }
        if (kind === planarPath && !(Math.hypot(site[3], site[4], site[5]) > 1e-8)) return null;
        const end = offset + length;
        if (!validRayTrace(view, offset, end, rays, bounces, cache.triangleBytes, triangleCount)) return null;
        if (index) {
            if (!index.insert(kind, site, rays, bounces, start, length)) return null;
            if (selected && keepsPath(runtimePaths, kind, rays)) {
                selected[selectedCount++] = start;
                selectedBytes += end - packedOffset - start;
            }
        } else {
            if (cache.entries.has(pathKey(kind, site, rays, bounces))) return null;
            cache.rememberPath(kind, site, rays, bounces, packed.subarray(offset - packedOffset, end - packedOffset));
        }
        offset = end;
    }
    if (offset !== limit) return null;
    if (index) {
        cache.runtimePaths = index.project(selected, selectedCount, selectedBytes);
        cache.pathBytes = cache.runtimePaths.pathBytes;
    }
    return cache;
}

/** Validate the preorder tree and enclosure against current source bounds
 * before its order or traversal data can influence any visibility query. */
export function unpackSurfaceHierarchy(packed, originalOrder, validCount, triangleBounds, leafSize) {
    if (packed?.order.length !== validCount) return null;
    const nodeCount = packed.links.length / 4;
    if (!Number.isInteger(nodeCount) || !nodeCount || nodeCount > 2 * validCount - 1
        || packed.bounds.length !== nodeCount * 6) return null;
    const used = new Uint8Array(triangleBounds.length / 6);
    for (let i = 0; i < validCount; ++i) used[originalOrder[i]] = 1;
    for (const triangle of packed.order) {
        if (used[triangle] !== 1) return null;
        used[triangle] = 0;
    }

    const nodes = Array(nodeCount);
    const endOfSubtree = new Uint32Array(nodeCount);
    for (let index = nodeCount - 1; index >= 0; --index) {
        const offset = index * 4;
        const start = packed.links[offset];
        const end = packed.links[offset + 1];
        const left = packed.links[offset + 2];
        const right = packed.links[offset + 3];
        if (start < 0 || end <= start || end > validCount) return null;
        const bounds = Array.from(packed.bounds.subarray(index * 6, index * 6 + 6));
        if (left === -1 && right === -1) {
            if (end - start > leafSize) return null;
            endOfSubtree[index] = index + 1;
            for (let axis = 0; axis < 3; ++axis) {
                let min = Infinity;
                let max = -Infinity;
                for (let i = start; i < end; ++i) {
                    const triangle = packed.order[i] * 6;
                    min = Math.min(min, triangleBounds[triangle + axis]);
                    max = Math.max(max, triangleBounds[triangle + axis + 3]);
                }
                if (bounds[axis] !== min || bounds[axis + 3] !== max) return null;
            }
        } else {
            if (left !== index + 1 || right <= left || right >= nodeCount || endOfSubtree[left] !== right
                || nodes[left].start !== start || nodes[left].end !== nodes[right].start || nodes[right].end !== end) return null;
            for (let axis = 0; axis < 3; ++axis) {
                if (bounds[axis] !== Math.min(nodes[left].bounds[axis], nodes[right].bounds[axis])
                    || bounds[axis + 3] !== Math.max(nodes[left].bounds[axis + 3], nodes[right].bounds[axis + 3])) return null;
            }
            endOfSubtree[index] = endOfSubtree[right];
        }
        nodes[index] = { bounds, start, end, left, right };
    }
    return nodes[0].start === 0 && nodes[0].end === validCount && endOfSubtree[0] === nodeCount ? nodes : null;
}
