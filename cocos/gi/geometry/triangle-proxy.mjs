import { buildStaticTriangleBVH } from './static-triangle-bvh.mjs';
import { radicalInverse } from '../sampling/low-discrepancy.mjs';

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

export function surfaceBiasForDiagonal(diagonal) {
    return Math.max(1e-6, Math.min(0.01, diagonal * 2e-5));
}

function prepareTriangles(snapshot, options) {
    const { positions, albedos, twoSided } = snapshot;
    const lightDomain = readDomain(snapshot.lightDomain);
    const triangleCount = positions?.length / 9;
    if (!(albedos instanceof Float32Array) || albedos.length !== triangleCount * 3
        || (twoSided !== undefined && (!(twoSided instanceof Uint8Array) || twoSided.length !== triangleCount))) {
        throw new Error('Invalid triangle snapshot: expected 9 position and 3 albedo components per triangle.');
    }

    for (let i = 0; i < albedos.length; ++i) {
        const value = albedos[i];
        if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error('Expected linear albedo in [0, 1].');
    }

    const surfaceCache = options.surfaceCache?.matchesSnapshot(snapshot) ? options.surfaceCache : undefined;
    const dimensions = lightDomain.max.map((value, axis) => value - lightDomain.min[axis]);
    const diagonal = Math.hypot(...dimensions);
    const surfaceBias = surfaceBiasForDiagonal(diagonal);
    const bvh = buildStaticTriangleBVH(positions, surfaceBias, surfaceCache?.hierarchy, options.includeTriangle);
    const { order, validCount, edges, normals, bounds: worldBounds,
        occluded, surfaceDistance, firstHitDistance, triangleDistance, packNodes } = bvh;
    if (surfaceCache) {
        if (bvh.restored) ++surfaceCache.bvhHits;
        else {
            if (surfaceCache.hierarchy) surfaceCache.discardPaths();
            surfaceCache.hierarchy = { order: order.slice(0, validCount), ...packNodes() };
        }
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
        const distance = triangleDistance(origin, direction, triangle);
        return Number.isFinite(distance) && distance > 0.5 * surfaceBias ? surfaceHitAt(triangle, direction, distance) : null;
    }

    /** A back face can block the ray even when the material does not reflect from that side. */
    function firstSurfaceHit(origin, direction, limit = Infinity) {
        const hit = { triangle: -1 };
        const distance = firstHitDistance(origin, direction, limit, hit);
        return hit.triangle < 0 ? null : surfaceHitAt(hit.triangle, direction, distance);
    }

    function packReceiverOccluders() {
        // Keep the main-thread copy bounded. Large scenes still have the depth atlas.
        if (validCount > 16_384) return undefined;
        const { bounds, links } = packNodes();
        const triangles = new Float32Array(validCount * 9);
        for (let i = 0; i < validCount; ++i) {
            const triangle = order[i];
            triangles.set(positions.subarray(triangle * 9, triangle * 9 + 3), i * 9);
            triangles.set(edges.subarray(triangle * 6, triangle * 6 + 6), i * 9 + 3);
        }
        return { bounds, links, triangles, surfaceBias };
    }

    const directionalEnd = [0, 0, 0];
    const rayLength = Math.hypot(
        worldBounds[3] - worldBounds[0],
        worldBounds[4] - worldBounds[1],
        worldBounds[5] - worldBounds[2],
    ) + 2 * surfaceBias;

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
    return { shared, bvh, diagonal };
}

/** The visibility-only Worker never samples reflective patches. */
export function buildOcclusionProxy(snapshot, options = {}) {
    return prepareTriangles(snapshot, options).shared;
}

/** Occlusion uses the full mesh. A separate bounded quadrature approximates
 * Lambertian surface exchange so triangle count does not square the solve. */
export function buildTriangleProxy(snapshot, options = {}) {
    const { shared, bvh, diagonal } = prepareTriangles(snapshot, options);
    if (options.occlusionOnly) return shared;
    const { positions, albedos, twoSided } = snapshot;
    const { lightDomain, surfaceBias } = shared;
    const { order, validCount, edges, normals, areas, triangleBounds } = bvh;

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
                // Advance once per location. Counting both faces would skip every
                // other base-2 sample and leave half of a two-sided triangle empty.
                const index = taken[stratum] + 1;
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

    // Keep broad-light/default placement behavior. Only a spotlight solve
    // uses denser surface quadrature so a small cone has more support.
    let spotlightProxy;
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
