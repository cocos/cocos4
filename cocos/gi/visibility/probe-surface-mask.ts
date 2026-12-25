import { Vec3 } from '../../core/math/vec3';
import type { ProbeReceiverOccluders } from './exact-probe-visibility';
import { finishProbeVisibilityWork } from './probe-visibility';

const tolerance = 1e-7;
const bitsPerWord = 32;
const fullWord = 0xffffffff;
const maxTriangleTestsPerTexel = 32;
const maxCoplanarTriangleRayTests = 4_194_304;

type Homogeneous = [x: number, y: number, w: number];
type TriangleQuery = (triangle: number, point: Readonly<Vec3>) => boolean;

const clipDistances: ReadonlyArray<(point: Homogeneous) => number> = [
    ([, , w]): number => w,
    ([, , w]): number => 1 - w,
    ([x]): number => x,
    ([x, , w]): number => w - x,
    ([, y]): number => y,
    ([, y, w]): number => w - y,
];

/** Rasterize triangle footprints on the receiver. Test each covered texel center with the exact scene ray convention. */
export function findSurfaceProbeMask (
    geometry: ProbeReceiverOccluders,
    origin: Readonly<Vec3>,
    edgeU: Readonly<Vec3>,
    edgeV: Readonly<Vec3>,
    probe: Readonly<Vec3>,
    triangleOccludes: TriangleQuery,
    pointIsVisible: (point: Readonly<Vec3>) => boolean,
    resolution: 32 | 64,
): Uint32Array | null {
    return finishProbeVisibilityWork(findSurfaceProbeMaskSteps(
        geometry,
        origin,
        edgeU,
        edgeV,
        probe,
        triangleOccludes,
        pointIsVisible,
        resolution,
        false,
    ));
}

export function* findSurfaceProbeMaskSteps (
    { bounds, links, triangles }: ProbeReceiverOccluders,
    origin: Readonly<Vec3>,
    edgeU: Readonly<Vec3>,
    edgeV: Readonly<Vec3>,
    probe: Readonly<Vec3>,
    triangleOccludes: TriangleQuery,
    pointIsVisible: (point: Readonly<Vec3>) => boolean,
    resolution: 32 | 64,
    cooperative = true,
): Generator<void, Uint32Array | null, undefined> {
    if (resolution !== 32 && resolution !== 64) return null;
    const normal = Vec3.cross(new Vec3(), edgeU, edgeV);
    const area = normal.length();
    if (!Number.isFinite(area) || area <= tolerance ** 2) return null;
    normal.multiplyScalar(1 / area);
    const relativeProbe = Vec3.subtract(new Vec3(), probe, origin);
    const probeHeight = Vec3.dot(normal, relativeProbe);
    if (!Number.isFinite(probeHeight) || !Number.isFinite(relativeProbe.lengthSqr())) return null;

    const wordsPerRow = resolution / bitsPerWord;
    const texelCount = resolution * resolution;
    const mask = new Uint32Array(wordsPerRow * resolution);
    const receiver = new Vec3();
    const atTexel = (column: number, row: number): Vec3 => {
        Vec3.scaleAndAdd(receiver, origin, edgeU, (column + 0.5) / resolution);
        return Vec3.scaleAndAdd(receiver, receiver, edgeV, (row + 0.5) / resolution);
    };
    if (Math.abs(probeHeight) <= tolerance) {
        // A probe in the receiving plane has no perspective projection. Retain the same segment tests in this rare case.
        if (triangles.length / 9 * texelCount > maxCoplanarTriangleRayTests) return null;
        for (let row = 0; row < resolution; ++row) {
            for (let column = 0; column < resolution; ++column) {
                if (cooperative && (column & 7) === 0) yield;
                if (!pointIsVisible(atTexel(column, row))) mask[row * wordsPerRow + (column >> 5)] |= 1 << (column & 31);
            }
        }
        return mask;
    }

    const projectU = Vec3.cross(new Vec3(), edgeV, normal).multiplyScalar(1 / area);
    const projectV = Vec3.cross(new Vec3(), normal, edgeU).multiplyScalar(1 / area);
    const probeU = Vec3.dot(projectU, relativeProbe);
    const probeV = Vec3.dot(projectV, relativeProbe);
    const depth = normal.clone().multiplyScalar(1 / probeHeight);
    const x = Vec3.scaleAndAdd(new Vec3(), projectU, depth, -probeU);
    const y = Vec3.scaleAndAdd(new Vec3(), projectV, depth, -probeV);
    const project = (point: Readonly<Vec3>): Homogeneous => [Vec3.dot(x, point), Vec3.dot(y, point), 1 - Vec3.dot(depth, point)];
    // Alternate min/max frustum planes. The upper planes have a constant term of one.
    const frustum = [depth, depth.clone().multiplyScalar(-1), x, Vec3.add(new Vec3(), x, depth).multiplyScalar(-1),
        y, Vec3.add(new Vec3(), y, depth).multiplyScalar(-1)];
    const stack = [0];
    const first = new Vec3();
    const next = new Vec3();
    const maxTriangleRayTests = maxTriangleTestsPerTexel * texelCount;
    let remaining = texelCount;
    let rayTests = 0;
    let geometrySteps = 0;
    while (stack.length) {
        if (cooperative && (++geometrySteps & 31) === 0) yield;
        const node = stack.pop()!;
        if (!intersectsFrustum(bounds, node * 6, origin, frustum)) continue;
        const link = node * 4;
        if (links[link + 2] >= 0) {
            stack.push(links[link + 3], links[link + 2]);
            continue;
        }
        for (let triangle = links[link]; triangle < links[link + 1]; ++triangle) {
            if (cooperative && (++geometrySteps & 31) === 0) yield;
            const start = triangle * 9;
            first.set(triangles[start] - origin.x, triangles[start + 1] - origin.y, triangles[start + 2] - origin.z);
            const a = project(first);
            const b = project(next.set(first.x + triangles[start + 3], first.y + triangles[start + 4], first.z + triangles[start + 5]));
            const c = project(next.set(first.x + triangles[start + 6], first.y + triangles[start + 7], first.z + triangles[start + 8]));
            const rect = footprint([a, b, c], resolution);
            if (!rect) continue;
            const [startColumn, startRow, endColumn, endRow] = rect;
            for (let row = startRow; row <= endRow; ++row) {
                if (cooperative && ((row - startRow) & 7) === 0) yield;
                const rowWord = row * wordsPerRow;
                if (mask[rowWord] === fullWord && (wordsPerRow === 1 || mask[rowWord + 1] === fullWord)) continue;
                for (let column = startColumn; column <= endColumn; ++column) {
                    const word = rowWord + (column >> 5);
                    const bit = 1 << (column & 31);
                    if (mask[word] & bit) continue;
                    if (++rayTests > maxTriangleRayTests) return null;
                    if (cooperative && (rayTests & 63) === 0) yield;
                    if (!triangleOccludes(triangle, atTexel(column, row))) continue;
                    mask[word] |= bit;
                    if (--remaining === 0) return mask;
                }
            }
        }
    }
    return mask;
}

function intersectsFrustum (
    bounds: Float32Array,
    start: number,
    origin: Readonly<Vec3>,
    planes: readonly Readonly<Vec3>[],
): boolean {
    for (let i = 0; i < planes.length; ++i) {
        const { x, y, z } = planes[i];
        const maxX = bounds[start + (x >= 0 ? 3 : 0)] - origin.x;
        const maxY = bounds[start + (y >= 0 ? 4 : 1)] - origin.y;
        const maxZ = bounds[start + (z >= 0 ? 5 : 2)] - origin.z;
        const distance = x * maxX + y * maxY + z * maxZ + (i % 2);
        const margin = tolerance * (1 + Math.abs(x) + Math.abs(y) + Math.abs(z));
        if (distance < -margin) return false;
    }
    return true;
}

function footprint (polygon: Homogeneous[], resolution: number): [number, number, number, number] | null {
    for (const distance of clipDistances) {
        polygon = clipPolygon(polygon, distance);
        if (!polygon.length) return null;
    }
    let minU = 1;
    let minV = 1;
    let maxU = 0;
    let maxV = 0;
    for (const [x, y, w] of polygon) {
        // A triangle touching the probe can project to infinity. Exact tests still reject near-probe intersections.
        if (w <= tolerance) return [0, 0, resolution - 1, resolution - 1];
        const u = x / w;
        const v = y / w;
        minU = Math.min(minU, u);
        minV = Math.min(minV, v);
        maxU = Math.max(maxU, u);
        maxV = Math.max(maxV, v);
    }
    const first = (value: number): number => Math.max(0, Math.ceil(resolution * (value - tolerance) - 0.5));
    const last = (value: number): number => Math.min(resolution - 1, Math.floor(resolution * (value + tolerance) - 0.5));
    return [first(minU), first(minV), last(maxU), last(maxV)];
}

function clipPolygon (polygon: readonly Homogeneous[], planeDistance: (point: Homogeneous) => number): Homogeneous[] {
    let a = polygon[polygon.length - 1];
    let distanceA = planeDistance(a) + tolerance;
    const result: Homogeneous[] = [];
    for (const b of polygon) {
        const distanceB = planeDistance(b) + tolerance;
        if ((distanceA >= 0) !== (distanceB >= 0)) {
            const t = distanceA / (distanceA - distanceB);
            result.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
        }
        if (distanceB >= 0) result.push(b);
        a = b;
        distanceA = distanceB;
    }
    return result;
}
