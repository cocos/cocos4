import { intersectsRayBounds, intersectsSegmentTriangle, rayTriangleParameter } from './ray-intersection-worker.mjs';

const leafSize = 8;

/**
 * Build a static BVH over non-indexed triangles. Positions stay in source order
 * and must remain immutable. The packed tree is optional and checked against the
 * source bounds before use. Queries reuse per-tree scratch arrays.
 */
export function buildStaticTriangleBVH(positions, surfaceBias = 0, hierarchy, includeTriangle) {
    const triangleCount = positions?.length / 9;
    if (!(positions instanceof Float32Array) || triangleCount < 1 || !Number.isInteger(triangleCount)
        || !Number.isFinite(surfaceBias) || surfaceBias < 0) {
        throw new Error('Expected triangles and a finite nonnegative surface bias.');
    }
    const order = new Uint32Array(triangleCount);
    const edges = new Float32Array(triangleCount * 6);
    const normals = new Float32Array(triangleCount * 3);
    const areas = new Float64Array(triangleCount);
    const triangleBounds = new Float32Array(triangleCount * 6);
    const centroids = new Float32Array(triangleCount * 3);
    let validCount = 0;
    for (let triangle = 0; triangle < triangleCount; ++triangle) {
        // Filter only the index list. Layer masks still address original triangles.
        if (includeTriangle && !includeTriangle(triangle)) continue;
        const offset = triangle * 9;
        const normalOffset = triangle * 3;
        const edgeOffset = triangle * 6;
        for (let axis = 0; axis < 3; ++axis) {
            const a = positions[offset + axis];
            const b = positions[offset + 3 + axis];
            const c = positions[offset + 6 + axis];
            if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) {
                throw new Error('Triangle coordinates must be finite.');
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

    const restored = hierarchy && unpackHierarchy(hierarchy, order, validCount, triangleBounds);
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
        // Preorder guarantees that the left child follows its parent. Keep
        // the first index beyond each subtree instead, so a miss needs no stack.
        const index = nodes.length;
        const node = { bounds, start, end, skip: index + 1, right: -1 };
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
        subdivide(start, midpoint);
        node.right = subdivide(midpoint, end);
        node.skip = nodes.length;
        return index;
    }

    if (restored) order.set(hierarchy.order);
    else subdivide(0, validCount);

    function packNodes() {
        const bounds = new Float32Array(nodes.length * 6);
        const links = new Int32Array(nodes.length * 4);
        for (const [index, node] of nodes.entries()) {
            bounds.set(node.bounds, index * 6);
            links.set([node.start, node.end, node.right < 0 ? -1 : index + 1, node.right], index * 4);
        }
        return { bounds, links };
    }

    function triangleDistance(origin, direction, triangle) {
        return rayTriangleParameter(origin, direction, positions, triangle * 9, edges, triangle * 6);
    }

    const rayDirection = [0, 0, 0];
    const inverseDirection = [0, 0, 0];

    function setInverseDirection(dx, dy, dz) {
        inverseDirection[0] = dx ? 1 / dx : 0;
        inverseDirection[1] = dy ? 1 / dy : 0;
        inverseDirection[2] = dz ? 1 / dz : 0;
    }

    // Keep an optional triangle hint per coherent ray group. Each query tests
    // the hinted triangle again, so the hint cannot change the result.
    const recentBlockers = [];
    function occluded(origin, end, group = -1) {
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
        if (group >= 0) {
            const hint = recentBlockers[group];
            // Repeat both tests with this segment and its own endpoint bias. A
            // miss (including a ray through a doorway) always traverses the BVH.
            if (hint && intersectsRayBounds(origin, inverseDirection, hint.bounds, 0, epsilon, 1 - epsilon)
                && intersectsSegmentTriangle(origin, rayDirection, positions, hint.triangle * 9, edges, hint.triangle * 6, epsilon)) return true;
        }
        for (let index = 0; index < nodes.length;) {
            const node = nodes[index];
            if (!intersectsRayBounds(origin, inverseDirection, node.bounds, 0, epsilon, 1 - epsilon)) {
                index = node.skip;
                continue;
            }
            ++index;
            if (node.right >= 0) continue;
            for (let i = node.start; i < node.end; ++i) {
                const triangle = order[i];
                if (intersectsSegmentTriangle(origin, rayDirection, positions, triangle * 9, edges, triangle * 6, epsilon)) {
                    if (group >= 0) {
                        const hint = recentBlockers[group] ??= {};
                        hint.bounds = node.bounds;
                        hint.triangle = triangle;
                    }
                    return true;
                }
            }
        }
        return false;
    }

    function surfaceDistance(point, limit = Infinity) {
        let bestSquared = limit * limit;
        for (let index = 0; index < nodes.length;) {
            const node = nodes[index];
            if (boxDistanceSquared(point, node.bounds) >= bestSquared) {
                index = node.skip;
                continue;
            }
            ++index;
            if (node.right >= 0) continue;
            for (let i = node.start; i < node.end; ++i) {
                bestSquared = Math.min(bestSquared, triangleDistanceSquared(point, positions, edges, order[i]));
            }
        }
        return Math.sqrt(bestSquared);
    }

    function firstHitDistance(origin, direction, limit, hit, bias = surfaceBias, excluded) {
        setInverseDirection(direction[0], direction[1], direction[2]);
        const epsilon = 0.5 * bias;
        let closest = limit;
        const ox = origin[0], oy = origin[1], oz = origin[2];
        const rx = inverseDirection[0], ry = inverseDirection[1], rz = inverseDirection[2];
        // Choose near and far slab endpoints once per ray, not once per node.
        // Keep the general test for parallel axes (including signed zero).
        const parallel = !rx || !ry || !rz || !Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rz);
        const x = rx < 0 ? 3 : 0, y = ry < 0 ? 4 : 1, z = rz < 0 ? 5 : 2;
        for (let index = 0; index < nodes.length;) {
            const node = nodes[index], b = node.bounds;
            const missed = parallel
                ? !intersectsRayBounds(origin, inverseDirection, b, 0, epsilon, closest)
                : Math.max(epsilon, (b[x] - ox) * rx, (b[y] - oy) * ry, (b[z] - oz) * rz)
                    > Math.min(closest, (b[3 - x] - ox) * rx, (b[5 - y] - oy) * ry, (b[7 - z] - oz) * rz);
            if (missed) {
                index = node.skip;
                continue;
            }
            ++index;
            if (node.right >= 0) continue;
            for (let i = node.start; i < node.end; ++i) {
                const triangle = order[i];
                if (excluded && excluded[triangle]) continue;
                const distance = rayTriangleParameter(origin, direction, positions, triangle * 9, edges, triangle * 6);
                if (distance > epsilon && distance < closest) {
                    closest = distance;
                    if (hit) hit.triangle = triangle;
                }
            }
        }
        return closest;
    }

    return {
        order, validCount, edges, normals, areas, triangleBounds, bounds: nodes[0].bounds,
        restored: !!restored, packNodes, occluded, surfaceDistance, firstHitDistance, triangleDistance,
    };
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

/** Validate the preorder tree and enclosure against current source bounds
 * before its order or traversal data can influence any visibility query. */
function unpackHierarchy(packed, originalOrder, validCount, triangleBounds) {
    if (!(packed.order instanceof Uint32Array) || packed.order.length !== validCount
        || !(packed.links instanceof Int32Array) || !(packed.bounds instanceof Float32Array)) return null;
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
            if (left !== index + 1 || right <= left || right >= nodeCount || nodes[left].skip !== right
                || nodes[left].start !== start || nodes[left].end !== nodes[right].start || nodes[right].end !== end) return null;
            for (let axis = 0; axis < 3; ++axis) {
                if (bounds[axis] !== Math.min(nodes[left].bounds[axis], nodes[right].bounds[axis])
                    || bounds[axis + 3] !== Math.max(nodes[left].bounds[axis + 3], nodes[right].bounds[axis + 3])) return null;
            }
        }
        nodes[index] = { bounds, start, end, skip: right < 0 ? index + 1 : nodes[right].skip, right };
    }
    return nodes[0].start === 0 && nodes[0].end === validCount && nodes[0].skip === nodeCount ? nodes : null;
}
