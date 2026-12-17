import { compressedSurfaceCacheRevision, compressGeometrySurfaceCachePayload,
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
const planarBounceCount = 2;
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
    if (kind === probePath) return rays >= 12 && rays <= 512 && bounces >= 1 && bounces <= 3;
    return kind === planarPath && (rays === 32 || rays === 64 || rays === 96) && bounces === planarBounceCount;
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

class GeometrySurfaceCache {
    constructor(snapshot) {
        const { positions, albedos, twoSided, lightDomain: { min, max } } = snapshot;
        this.snapshot = {
            positions: positions.slice(),
            albedos: albedos.slice(),
            twoSided: twoSided?.slice(),
            lightDomain: { min: Array.from(min), max: Array.from(max) },
        };
        this.triangleBytes = positions.length / 9 <= 65536 ? 2 : 4;
        this.recordBytes = this.triangleBytes + 2;
        this.hierarchy = null;
        this.entries = new Map();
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
        const paths = this.entries.get(pathKey(probePath, site, rays, bounces))?.paths;
        if (paths) ++this.probeHits;
        return paths;
    }

    rememberProbe(site, rays, bounces, paths) {
        this.rememberPath(probePath, site, rays, bounces, paths);
    }

    findPlanar(site, rays) {
        const paths = this.entries.get(pathKey(planarPath, site, rays, planarBounceCount))?.paths;
        if (paths) ++this.planarHits;
        return paths;
    }

    rememberPlanar(site, rays, paths) {
        this.rememberPath(planarPath, site, rays, planarBounceCount, paths);
    }

    rememberPath(kind, site, rays, bounces, paths) {
        const key = pathKey(kind, site, rays, bounces);
        if (this.entries.has(key) || this.entries.size >= maximumEntries
            || this.pathBytes + paths.byteLength > maximumPathBytes) return;
        this.entries.set(key, { kind, site: Array.from(site), rays, bounces, paths });
        this.pathBytes += paths.byteLength;
    }

    discardPaths() {
        this.entries.clear();
        this.pathBytes = 0;
    }

    retainLayout(positions, sites, fineRayCount) {
        const keys = new Set();
        const collect = (points, kind, rays, bounces) => {
            for (const point of points) keys.add(pathKey(kind, point, rays, bounces));
        };
        collect(positions, probePath, defaultProbeRayCount, defaultProbeBounceCount);
        collect(sites.boxes, probePath, boxReceiverRayCount, defaultProbeBounceCount);
        collect(sites.coarse, planarPath, coarsePlanarRayCount, planarBounceCount);
        collect(sites.fine, planarPath, fineRayCount, planarBounceCount);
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
            entryCount: this.entries.size,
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
    return compressGeometrySurfaceCachePayload(storage.slice(0, offset + 4));
}

export function decodeGeometrySurfaceCache(payload, snapshot, { occlusionOnly = false } = {}) {
    if (!littleEndian || !(payload instanceof ArrayBuffer) || !validScene(snapshot)
        || payload.byteLength < 8 || payload.byteLength > maximumFileBytes) return null;
    const wrapper = new DataView(payload);
    if (wrapper.getUint32(0, true) !== magic) return null;
    if (wrapper.getUint32(4, true) === compressedSurfaceCacheRevision) {
        payload = decompressGeometrySurfaceCachePayload(payload, headerBytes + 4, maximumFileBytes);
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
    if (offset + (validCount + nodeCount * 10) * 4 > limit
        || view.getUint32(limit, true) !== checksum(bytes.subarray(0, limit))) return null;

    function readArray(type, length) {
        const end = offset + length * 4;
        const array = new type(payload.slice(offset, end));
        offset = end;
        return array;
    }

    const cache = new GeometrySurfaceCache(snapshot);
    cache.hierarchy = { order: readArray(Uint32Array, validCount), bounds: readArray(Float32Array, nodeCount * 6),
        links: readArray(Int32Array, nodeCount * 4) };
    // Occlusion uses only the hierarchy. Do not retain reflection paths across a material change.
    if (occlusionOnly) return cache;
    const packed = bytes.slice(offset, limit);
    const packedOffset = offset;
    const triangleCount = snapshot.positions.length / 9;
    for (let i = 0; i < entries; ++i) {
        if (offset + 8 > limit) return null;
        const kind = view.getUint8(offset);
        const bounces = view.getUint8(offset + 1);
        const rays = view.getUint16(offset + 2, true);
        const records = view.getUint32(offset + 4, true);
        const length = records * cache.recordBytes;
        const siteSize = kind === planarPath ? 6 : 3;
        offset += 8;
        if (!validPathSettings(kind, rays, bounces) || records > rays * bounces
            || cache.pathBytes + length > maximumPathBytes || offset + siteSize * 8 + length > limit) return null;
        const site = [];
        for (let coordinate = 0; coordinate < siteSize; ++coordinate) {
            const value = view.getFloat64(offset, true);
            if (!Number.isFinite(value)) return null;
            site.push(value);
            offset += 8;
        }
        if (kind === planarPath && !(Math.hypot(...site.slice(3)) > 1e-8)) return null;
        if (cache.entries.has(pathKey(kind, site, rays, bounces))) return null;
        const end = offset + length;
        if (!validRayTrace(view, offset, end, rays, bounces, cache.triangleBytes, triangleCount)) return null;
        cache.rememberPath(kind, site, rays, bounces, packed.subarray(offset - packedOffset, end - packedOffset));
        offset = end;
    }
    return offset === limit ? cache : null;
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
