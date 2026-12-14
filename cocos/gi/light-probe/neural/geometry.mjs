import { unpackSurfaceHierarchy } from './geometry-surface-cache.mjs';

export const triangleProxyVersion = 'static-triangle-diffuse-proxy-v1';

const leafSize = 8;
const defaultPatchBudget = 384;
const maxPatchBudget = 512;
const spotlightPatchBudget = 8192;

function readDomain(value) {
    const { min, max } = value ?? {};
    if (min?.length !== 3 || max?.length !== 3
        || !Array.from(min).every((number, axis) => Number.isFinite(number)
            && Number.isFinite(max[axis]) && number < max[axis])) {
        throw new Error('Light bounds must have three finite, increasing intervals.');
    }
    return { min: Array.from(min), max: Array.from(max) };
}

function radicalInverse(index, base) {
    let factor = 1;
    let value = 0;
    while (index) {
        factor /= base;
        value += (index % base) * factor;
        index = Math.floor(index / base);
    }
    return value;
}

/** Occlusion uses the full mesh. A separate bounded quadrature approximates
 * Lambertian surface exchange so triangle count does not square the solve. */
export function buildTriangleProxy(snapshot, options = {}) {
    const { positions, albedos, twoSided } = snapshot;
    const lightDomain = readDomain(snapshot.lightDomain);
    const triangleCount = positions?.length / 9;
    if (!(positions instanceof Float32Array) || triangleCount < 1 || !Number.isInteger(triangleCount)
        || !(albedos instanceof Float32Array) || albedos.length !== triangleCount * 3
        || (twoSided !== undefined && (!(twoSided instanceof Uint8Array) || twoSided.length !== triangleCount))) {
        throw new Error('Invalid triangle snapshot: expected 9 position and 3 albedo components per triangle.');
    }

    const order = new Uint32Array(triangleCount);
    const edges = new Float32Array(triangleCount * 6);
    const normals = new Float32Array(triangleCount * 3);
    const areas = new Float64Array(triangleCount);
    const triangleBounds = new Float32Array(triangleCount * 6);
    const centroids = new Float32Array(triangleCount * 3);
    let validCount = 0;
    for (let triangle = 0; triangle < triangleCount; ++triangle) {
        const offset = triangle * 9;
        const normalOffset = triangle * 3;
        const edgeOffset = triangle * 6;
        for (let axis = 0; axis < 3; ++axis) {
            const a = positions[offset + axis];
            const b = positions[offset + 3 + axis];
            const c = positions[offset + 6 + axis];
            const albedo = albedos[normalOffset + axis];
            if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)
                || !Number.isFinite(albedo) || albedo < 0 || albedo > 1) {
                throw new Error('Triangle snapshot must contain finite coordinates and linear albedo in [0, 1].');
            }
            edges[edgeOffset + axis] = b - a;
            edges[edgeOffset + 3 + axis] = c - a;
            triangleBounds[edgeOffset + axis] = Math.min(a, b, c);
            triangleBounds[edgeOffset + 3 + axis] = Math.max(a, b, c);
            centroids[normalOffset + axis] = (a + b + c) / 3;
        }
        const ux = edges[edgeOffset];
        const uy = edges[edgeOffset + 1];
        const uz = edges[edgeOffset + 2];
        const vx = edges[edgeOffset + 3];
        const vy = edges[edgeOffset + 4];
        const vz = edges[edgeOffset + 5];
        const nx = uy * vz - uz * vy;
        const ny = uz * vx - ux * vz;
        const nz = ux * vy - uy * vx;
        const twiceArea = Math.hypot(nx, ny, nz);
        if (!(twiceArea > 0) || !Number.isFinite(twiceArea)) continue;
        normals[normalOffset] = nx / twiceArea;
        normals[normalOffset + 1] = ny / twiceArea;
        normals[normalOffset + 2] = nz / twiceArea;
        areas[triangle] = twiceArea * 0.5;
        order[validCount++] = triangle;
    }
    if (!validCount) throw new Error('The static scene contains no nondegenerate triangles.');

    const surfaceCache = options.surfaceCache?.matchesSnapshot(snapshot) ? options.surfaceCache : undefined;
    const restored = surfaceCache && unpackSurfaceHierarchy(surfaceCache.hierarchy, order, validCount, triangleBounds, leafSize);
    const nodes = restored || [];
    function subdivide(start, end) {
        const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
        const centersMin = [Infinity, Infinity, Infinity];
        const centersMax = [-Infinity, -Infinity, -Infinity];
        for (let i = start; i < end; ++i) {
            const triangle = order[i];
            for (let axis = 0; axis < 3; ++axis) {
                const center = centroids[triangle * 3 + axis];
                centersMin[axis] = Math.min(centersMin[axis], center);
                centersMax[axis] = Math.max(centersMax[axis], center);
                bounds[axis] = Math.min(bounds[axis], triangleBounds[triangle * 6 + axis]);
                bounds[axis + 3] = Math.max(bounds[axis + 3], triangleBounds[triangle * 6 + 3 + axis]);
            }
        }
        const node = { bounds, start, end, left: -1, right: -1 };
        const index = nodes.length;
        nodes.push(node);
        if (end - start <= leafSize) return index;
        const extent = centersMax.map((value, axis) => value - centersMin[axis]);
        const axis = extent.indexOf(Math.max(...extent));
        const split = (centersMin[axis] + centersMax[axis]) * 0.5;
        let lo = start;
        let hi = end - 1;
        while (lo <= hi) {
            if (centroids[order[lo] * 3 + axis] < split) {
                ++lo;
            } else {
                const triangle = order[hi];
                order[hi--] = order[lo];
                order[lo] = triangle;
            }
        }
        const minSide = (end - start) / 16;
        const midpoint = lo - start < minSide || end - lo < minSide ? (start + end) >>> 1 : lo;
        node.left = subdivide(start, midpoint);
        node.right = subdivide(midpoint, end);
        return index;
    }

    if (restored) {
        order.set(surfaceCache.hierarchy.order);
        ++surfaceCache.bvhHits;
    } else {
        subdivide(0, validCount);
        if (surfaceCache) {
            if (surfaceCache.hierarchy) surfaceCache.discardPaths();
            const bounds = new Float32Array(nodes.length * 6);
            const links = new Int32Array(nodes.length * 4);
            for (const [index, node] of nodes.entries()) {
                bounds.set(node.bounds, index * 6);
                links.set([node.start, node.end, node.left, node.right], index * 4);
            }
            surfaceCache.hierarchy = { order: order.slice(0, validCount), bounds, links };
        }
    }
    const dimensions = lightDomain.max.map((value, axis) => value - lightDomain.min[axis]);
    const diagonal = Math.hypot(...dimensions);
    const surfaceBias = Math.max(1e-6, Math.min(0.01, diagonal * 2e-5));
    // Favor the part of a large scene that can influence the trained volume.
    // The reciprocal importance in each patch's area retains the area measure.
    const influence = Math.max(1e-3, diagonal * 0.5);
    function importance(triangle) {
        const offset = triangle * 6;
        let outsideSquared = 0;
        for (let axis = 0; axis < 3; ++axis) {
            const separation = Math.max(0, lightDomain.min[axis] - triangleBounds[offset + 3 + axis],
                triangleBounds[offset + axis] - lightDomain.max[axis]);
            outsideSquared += separation * separation;
        }
        return 1 / (1 + outsideSquared / (influence * influence));
    }

    function samplePatches(requestedPatches, maximum) {
        if (!Number.isInteger(requestedPatches) || requestedPatches < 2 || requestedPatches > maximum) {
            throw new Error('Invalid diffuse patch budget.');
        }
        const [singleWeight, pairedWeight] = weights;
        let pairs = Math.round(requestedPatches * pairedWeight / (singleWeight + pairedWeight * 2));
        if (pairedWeight > 0 && singleWeight > 0 && requestedPatches >= 3) {
            pairs = Math.max(1, Math.min(pairs, Math.floor((requestedPatches - 1) / 2)));
        }
        pairs = Math.min(pairs, Math.floor(requestedPatches / 2));
        const singles = singleWeight > 0 ? requestedPatches - 2 * pairs : 0;
        const intervals = [singles ? singleWeight / singles : 0, pairs ? pairedWeight / pairs : 0];
        const totals = [0, 0];
        const taken = [0, 0];
        const patches = [];
        function addPatch(triangle, facing, area, u, v) {
            const offset = triangle * 9;
            const edgeOffset = triangle * 6;
            const normalOffset = triangle * 3;
            const normal = [0, 1, 2].map((axis) => facing * normals[normalOffset + axis]);
            const point = [0, 1, 2].map((axis) => positions[offset + axis]
                + u * edges[edgeOffset + axis] + v * edges[edgeOffset + 3 + axis]
                + normal[axis] * surfaceBias);
            patches.push({
                point,
                normal,
                albedo: albedos.subarray(normalOffset, normalOffset + 3),
                surfaceIndex: triangle,
                area,
            });
        }

        for (let i = 0; i < validCount; ++i) {
            const triangle = order[i];
            const stratum = twoSided?.[triangle] ? 1 : 0;
            const interval = intervals[stratum];
            if (!interval) continue;
            const patchImportance = importance(triangle);
            totals[stratum] += areas[triangle] * patchImportance;
            while ((taken[stratum] + 0.5) * interval < totals[stratum]) {
                // Keep each location on the exact scene mesh. Pair the orientations
                // of a two-sided sheet so thin triangles can reflect on both sides.
                const index = patches.length + 1;
                const r = Math.sqrt(radicalInverse(index, 2));
                const s = radicalInverse(index, 3);
                const u = r * (1 - s);
                const v = r * s;
                const area = interval / patchImportance;
                addPatch(triangle, 1, area, u, v);
                if (stratum) addPatch(triangle, -1, area, u, v);
                ++taken[stratum];
            }
        }
        return patches;
    }

    const stack = [];
    const rayDirection = [0, 0, 0];
    const inverseDirection = [0, 0, 0];
    const directionalEnd = [0, 0, 0];

    function setInverseDirection(dx, dy, dz) {
        inverseDirection[0] = dx ? 1 / dx : 0;
        inverseDirection[1] = dy ? 1 / dy : 0;
        inverseDirection[2] = dz ? 1 / dz : 0;
    }

    // Adjacent cone rays often reach patches behind the same wall. Keep just a
    // triangle hint per probe on this immutable proxy, never a visibility bit.
    const recentBlockers = [];
    function occluded(origin, end, probe = -1) {
        const dx = end[0] - origin[0];
        const dy = end[1] - origin[1];
        const dz = end[2] - origin[2];
        const distance = Math.hypot(dx, dy, dz);
        if (distance <= surfaceBias) return false;
        const epsilon = 0.5 * surfaceBias / distance;
        rayDirection[0] = dx;
        rayDirection[1] = dy;
        rayDirection[2] = dz;
        setInverseDirection(dx, dy, dz);
        if (probe >= 0) {
            const hint = recentBlockers[probe];
            // Repeat both tests with this segment and its own endpoint bias. A
            // miss (including a ray through a doorway) always traverses the BVH.
            if (hint && crossesBox(origin, inverseDirection, hint.bounds, epsilon)
                && crossesTriangle(origin, rayDirection, positions, edges, hint.triangle, epsilon)) return true;
        }
        let queued = 1;
        stack[0] = 0;
        while (queued) {
            const node = nodes[stack[--queued]];
            if (!crossesBox(origin, inverseDirection, node.bounds, epsilon)) continue;
            if (node.left >= 0) {
                stack[queued++] = node.right;
                stack[queued++] = node.left;
            } else {
                for (let i = node.start; i < node.end; ++i) {
                    if (crossesTriangle(origin, rayDirection, positions, edges, order[i], epsilon)) {
                        if (probe >= 0) {
                            const hint = recentBlockers[probe] ??= {};
                            hint.bounds = node.bounds;
                            hint.triangle = order[i];
                        }
                        return true;
                    }
                }
            }
        }
        return false;
    }

    function surfaceDistance(point, limit = Infinity) {
        let bestSquared = limit * limit;
        let queued = 1;
        stack[0] = 0;
        while (queued) {
            const node = nodes[stack[--queued]];
            if (boxDistanceSquared(point, node.bounds) >= bestSquared) continue;
            if (node.left >= 0) {
                stack[queued++] = node.right;
                stack[queued++] = node.left;
            } else {
                for (let i = node.start; i < node.end; ++i) {
                    bestSquared = Math.min(bestSquared, triangleDistanceSquared(point, positions, edges, order[i]));
                }
            }
        }
        return Math.sqrt(bestSquared);
    }

    function firstHitDistance(origin, direction, limit, hit) {
        setInverseDirection(direction[0], direction[1], direction[2]);
        const epsilon = 0.5 * surfaceBias;
        let closest = limit;
        let queued = 1;
        stack[0] = 0;
        while (queued) {
            const node = nodes[stack[--queued]];
            if (!crossesBox(origin, inverseDirection, node.bounds, epsilon, closest)) continue;
            if (node.left >= 0) {
                stack[queued++] = node.right;
                stack[queued++] = node.left;
            } else {
                for (let i = node.start; i < node.end; ++i) {
                    const triangle = order[i];
                    const distance = triangleIntersection(origin, direction, positions, edges, triangle);
                    if (distance > epsilon && distance < closest) {
                        closest = distance;
                        if (hit) hit.triangle = triangle;
                    }
                }
            }
        }
        return closest;
    }

    function surfaceHitAt(triangle, direction, distance) {
        const address = triangle * 3;
        const normal = [normals[address], normals[address + 1], normals[address + 2]];
        const front = normal[0] * direction[0] + normal[1] * direction[1] + normal[2] * direction[2] < 0;
        if (!front && !twoSided?.[triangle]) return { distance, normal, albedo: null, triangle };
        if (!front) for (let axis = 0; axis < 3; ++axis) normal[axis] = -normal[axis];
        return { distance, normal, albedo: albedos.subarray(address, address + 3), triangle };
    }

    function replaySurfaceHit(origin, direction, triangle) {
        const distance = triangleIntersection(origin, direction, positions, edges, triangle);
        return Number.isFinite(distance) && distance > 0.5 * surfaceBias ? surfaceHitAt(triangle, direction, distance) : null;
    }

    /** A back face can block the ray even when the material does not reflect from that side. */
    function firstSurfaceHit(origin, direction, limit = Infinity) {
        const hit = { triangle: -1 };
        const distance = firstHitDistance(origin, direction, limit, hit);
        return hit.triangle < 0 ? null : surfaceHitAt(hit.triangle, direction, distance);
    }

    function packReceiverOccluders(includeMaterials = false) {
        // Keep the main-thread copy bounded. Large scenes still have the depth atlas.
        if (validCount > 16_384) return undefined;
        const bounds = new Float32Array(nodes.length * 6);
        const links = new Int32Array(nodes.length * 4);
        for (const [index, node] of nodes.entries()) {
            bounds.set(node.bounds, index * 6);
            links.set([node.start, node.end, node.left, node.right], index * 4);
        }
        const triangles = new Float32Array(validCount * 9);
        const materials = includeMaterials ? new Float32Array(validCount * 7) : undefined;
        for (let i = 0; i < validCount; ++i) {
            const triangle = order[i];
            triangles.set(positions.subarray(triangle * 9, triangle * 9 + 3), i * 9);
            triangles.set(edges.subarray(triangle * 6, triangle * 6 + 6), i * 9 + 3);
            if (materials) {
                materials.set(normals.subarray(triangle * 3, triangle * 3 + 3), i * 7);
                materials.set(albedos.subarray(triangle * 3, triangle * 3 + 3), i * 7 + 3);
                materials[i * 7 + 6] = twoSided?.[triangle] ?? 0;
            }
        }
        return { bounds, links, triangles, surfaceBias, ...(materials ? { materials } : {}) };
    }

    const worldBounds = nodes[0].bounds;
    const rayLength = Math.hypot(
        worldBounds[3] - worldBounds[0],
        worldBounds[4] - worldBounds[1],
        worldBounds[5] - worldBounds[2],
    ) + 2 * surfaceBias;

    // Keep broad-light/default placement behavior. Only a spotlight solve
    // uses denser surface quadrature so a small cone has more support.
    let spotlightProxy;
    const shared = {
        lightDomain,
        surfaceCache,
        triangleCount: validCount,
        surfaceBias,
        occluded,
        firstHitDistance,
        firstSurfaceHit,
        replaySurfaceHit,
        packReceiverOccluders,
        // Unit direction from a surface sample toward a distant light. A
        // segment longer than the mesh diagonal reaches past every blocker.
        occludedDirection: (point, direction) => {
            for (let axis = 0; axis < 3; ++axis) directionalEnd[axis] = point[axis] + direction[axis] * rayLength;
            return occluded(point, directionalEnd);
        },
        surfaceDistance,
        nearSurface: (point, clearance) => surfaceDistance(point, clearance) < clearance,
    };
    if (options.occlusionOnly) return shared;

    // The pair stratum represents twice the physical area in oriented samples.
    const weights = [0, 0];
    for (let i = 0; i < validCount; ++i) {
        const triangle = order[i];
        weights[twoSided?.[triangle] ? 1 : 0] += areas[triangle] * importance(triangle);
    }
    return {
        ...shared,
        patches: samplePatches(options.patchBudget ?? defaultPatchBudget, maxPatchBudget),
        spotlightProxy: () => (spotlightProxy ??= {
            ...shared,
            patches: samplePatches(spotlightPatchBudget, spotlightPatchBudget),
        }),
    };
}

function crossesBox(origin, inverse, bounds, epsilon, end = 1 - epsilon) {
    let entry = epsilon;
    let exit = end;
    for (let axis = 0; axis < 3; ++axis) {
        const x = origin[axis];
        const inv = inverse[axis];
        if (!inv) {
            if (x < bounds[axis] || x > bounds[axis + 3]) return false;
            continue;
        }
        const a = (bounds[axis] - x) * inv;
        const b = (bounds[axis + 3] - x) * inv;
        entry = Math.max(entry, Math.min(a, b));
        exit = Math.min(exit, Math.max(a, b));
        if (entry > exit) return false;
    }
    return true;
}

function crossesTriangle(origin, direction, positions, edges, triangle, epsilon) {
    const distance = triangleIntersection(origin, direction, positions, edges, triangle);
    return distance > epsilon && distance < 1 - epsilon;
}

function triangleIntersection(origin, direction, positions, edges, triangle) {
    const offset = triangle * 9;
    const edgeOffset = triangle * 6;
    const ux = edges[edgeOffset];
    const uy = edges[edgeOffset + 1];
    const uz = edges[edgeOffset + 2];
    const vx = edges[edgeOffset + 3];
    const vy = edges[edgeOffset + 4];
    const vz = edges[edgeOffset + 5];
    const dx = direction[0];
    const dy = direction[1];
    const dz = direction[2];
    const hx = dy * vz - dz * vy;
    const hy = dz * vx - dx * vz;
    const hz = dx * vy - dy * vx;
    const det = ux * hx + uy * hy + uz * hz;
    if (det === 0) return Infinity;
    const rx = origin[0] - positions[offset];
    const ry = origin[1] - positions[offset + 1];
    const rz = origin[2] - positions[offset + 2];
    const inv = 1 / det;
    const u = (rx * hx + ry * hy + rz * hz) * inv;
    if (u < -1e-7 || u > 1 + 1e-7) return Infinity;
    const qx = ry * uz - rz * uy;
    const qy = rz * ux - rx * uz;
    const qz = rx * uy - ry * ux;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < -1e-7 || u + v > 1 + 1e-7) return Infinity;
    return (vx * qx + vy * qy + vz * qz) * inv;
}

function boxDistanceSquared(point, bounds) {
    let result = 0;
    for (let axis = 0; axis < 3; ++axis) {
        const delta = Math.max(0, bounds[axis] - point[axis], point[axis] - bounds[axis + 3]);
        result += delta * delta;
    }
    return result;
}

function triangleDistanceSquared(point, positions, edges, triangle) {
    const offset = triangle * 9;
    const edgeOffset = triangle * 6;
    const ax = positions[offset] - point[0];
    const ay = positions[offset + 1] - point[1];
    const az = positions[offset + 2] - point[2];
    const ux = edges[edgeOffset];
    const uy = edges[edgeOffset + 1];
    const uz = edges[edgeOffset + 2];
    const vx = edges[edgeOffset + 3];
    const vy = edges[edgeOffset + 4];
    const vz = edges[edgeOffset + 5];
    const uu = ux * ux + uy * uy + uz * uz;
    const uv = ux * vx + uy * vy + uz * vz;
    const vv = vx * vx + vy * vy + vz * vz;
    const bu = -(ax * ux + ay * uy + az * uz);
    const bv = -(ax * vx + ay * vy + az * vz);
    const determinant = uu * vv - uv * uv;
    if (determinant > 0) {
        const s = (bu * vv - bv * uv) / determinant;
        const t = (bv * uu - bu * uv) / determinant;
        if (s >= 0 && t >= 0 && s + t <= 1) {
            return (ax + s * ux + t * vx) ** 2 + (ay + s * uy + t * vy) ** 2 + (az + s * uz + t * vz) ** 2;
        }
    }
    const s = Math.max(0, Math.min(1, bu / uu));
    const t = Math.max(0, Math.min(1, bv / vv));
    const wx = vx - ux;
    const wy = vy - uy;
    const wz = vz - uz;
    const wLengthSquared = wx * wx + wy * wy + wz * wz;
    const w = Math.max(0, Math.min(1, -(wx * (ax + ux) + wy * (ay + uy) + wz * (az + uz)) / wLengthSquared));
    return Math.min(
        (ax + s * ux) ** 2 + (ay + s * uy) ** 2 + (az + s * uz) ** 2,
        (ax + t * vx) ** 2 + (ay + t * vy) ** 2 + (az + t * vz) ** 2,
        (ax + ux + w * wx) ** 2 + (ay + uy + w * wy) ** 2 + (az + uz + w * wz) ** 2,
    );
}
