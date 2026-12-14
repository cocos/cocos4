import { Vec3 } from '../../../core/math/vec3';
import { finishProbeVisibilityWork } from './probe-visibility';

type Segment = [number, number, number, number];

const planeEpsilon = 1e-5;
const uvEpsilon = 1e-5;
const maxVisitedNodes = 4096;
const maxTestedTriangles = 1024;

/** Intersect static triangle geometry with the biased receiver plane, in its normalized UV coordinates. */
export function findSurfaceBlockers (
    bounds: Float32Array,
    links: Int32Array,
    triangles: Float32Array,
    origin: Readonly<Vec3>,
    edgeU: Readonly<Vec3>,
    edgeV: Readonly<Vec3>,
    maxSegments: number,
): readonly number[] | null {
    return finishProbeVisibilityWork(findSurfaceBlockerSteps(bounds, links, triangles, origin, edgeU, edgeV, maxSegments, false));
}

export function* findSurfaceBlockerSteps (
    bounds: Float32Array,
    links: Int32Array,
    triangles: Float32Array,
    origin: Readonly<Vec3>,
    edgeU: Readonly<Vec3>,
    edgeV: Readonly<Vec3>,
    maxSegments: number,
    cooperative = true,
): Generator<void, readonly number[] | null, undefined> {
    const normal = Vec3.cross(new Vec3(), edgeU, edgeV);
    const area = normal.length();
    if (!Number.isFinite(origin.x) || !Number.isFinite(origin.y) || !Number.isFinite(origin.z)
        || !Number.isFinite(area) || area <= planeEpsilon ** 2 || !Number.isSafeInteger(maxSegments) || maxSegments < 1) return null;
    normal.multiplyScalar(1 / area);
    const projectU = Vec3.cross(new Vec3(), edgeV, normal).multiplyScalar(1 / area);
    const projectV = Vec3.cross(new Vec3(), normal, edgeU).multiplyScalar(1 / area);
    const lower = new Vec3(
        origin.x + Math.min(0, edgeU.x) + Math.min(0, edgeV.x) - planeEpsilon,
        origin.y + Math.min(0, edgeU.y) + Math.min(0, edgeV.y) - planeEpsilon,
        origin.z + Math.min(0, edgeU.z) + Math.min(0, edgeV.z) - planeEpsilon,
    );
    const upper = new Vec3(
        origin.x + Math.max(0, edgeU.x) + Math.max(0, edgeV.x) + planeEpsilon,
        origin.y + Math.max(0, edgeU.y) + Math.max(0, edgeV.y) + planeEpsilon,
        origin.z + Math.max(0, edgeU.z) + Math.max(0, edgeV.z) + planeEpsilon,
    );
    const absNormal = new Vec3(Math.abs(normal.x), Math.abs(normal.y), Math.abs(normal.z));
    const vertices = [new Vec3(), new Vec3(), new Vec3()];
    const distances = [0, 0, 0];
    const segments: Segment[] = [];
    const stack = [0];
    let visitedNodes = 0;
    let testedTriangles = 0;
    while (stack.length) {
        if (++visitedNodes > maxVisitedNodes) return null;
        if (cooperative && (visitedNodes & 31) === 0) yield;
        const node = stack.pop()!;
        const offset = node * 6;
        if (!overlapsPlane(bounds, offset, origin, normal, absNormal, lower, upper)) continue;
        const link = node * 4;
        if (links[link + 2] >= 0) {
            stack.push(links[link + 3], links[link + 2]);
            continue;
        }
        for (let triangle = links[link]; triangle < links[link + 1]; ++triangle) {
            if (++testedTriangles > maxTestedTriangles) return null;
            if (cooperative && (testedTriangles & 15) === 0) yield;
            const start = triangle * 9;
            const first = vertices[0].set(triangles[start] - origin.x, triangles[start + 1] - origin.y, triangles[start + 2] - origin.z);
            vertices[1].set(first.x + triangles[start + 3], first.y + triangles[start + 4], first.z + triangles[start + 5]);
            vertices[2].set(first.x + triangles[start + 6], first.y + triangles[start + 7], first.z + triangles[start + 8]);
            for (let i = 0; i < 3; ++i) {
                const distance = Vec3.dot(vertices[i], normal);
                distances[i] = Math.abs(distance) <= planeEpsilon ? 0 : distance;
            }
            const segment = intersectTriangle(vertices, distances, projectU, projectV);
            if (segment) joinCollinearSegments(segments, segment);
            // Return no result if the complexity budget is exceeded. A truncated set can expose a room past a wall.
            if (segments.length > 4 * maxSegments) return null;
        }
    }
    if (segments.length > maxSegments) return null;
    const result: number[] = [];
    for (const segment of segments) result.push(...segment);
    return result;
}

function overlapsPlane (
    bounds: Float32Array,
    offset: number,
    origin: Readonly<Vec3>,
    normal: Readonly<Vec3>,
    absNormal: Readonly<Vec3>,
    lower: Readonly<Vec3>,
    upper: Readonly<Vec3>,
): boolean {
    const minX = bounds[offset];
    const minY = bounds[offset + 1];
    const minZ = bounds[offset + 2];
    const maxX = bounds[offset + 3];
    const maxY = bounds[offset + 4];
    const maxZ = bounds[offset + 5];
    if (maxX < lower.x || minX > upper.x || maxY < lower.y || minY > upper.y || maxZ < lower.z || minZ > upper.z) return false;
    const twiceDistance = normal.x * (minX + maxX - 2 * origin.x)
        + normal.y * (minY + maxY - 2 * origin.y) + normal.z * (minZ + maxZ - 2 * origin.z);
    const twiceRadius = absNormal.x * (maxX - minX) + absNormal.y * (maxY - minY) + absNormal.z * (maxZ - minZ);
    return Math.abs(twiceDistance) <= twiceRadius + 2 * planeEpsilon;
}

function intersectTriangle (
    vertices: readonly Readonly<Vec3>[],
    distances: readonly number[],
    projectU: Readonly<Vec3>,
    projectV: Readonly<Vec3>,
): Segment | null {
    const min = Math.min(distances[0], distances[1], distances[2]);
    const max = Math.max(distances[0], distances[1], distances[2]);
    if (min > 0 || max < 0 || (min === 0 && max === 0)) return null;
    const points: number[] = [];
    for (let i = 0; i < 3; ++i) {
        const j = (i + 1) % 3;
        const a = vertices[i];
        if (distances[i] === 0) {
            points.push(Vec3.dot(a, projectU), Vec3.dot(a, projectV));
        } else if (distances[i] * distances[j] < 0) {
            const b = vertices[j];
            const t = distances[i] / (distances[i] - distances[j]);
            const u = Vec3.dot(a, projectU);
            const v = Vec3.dot(a, projectV);
            points.push(u + t * (Vec3.dot(b, projectU) - u), v + t * (Vec3.dot(b, projectV) - v));
        }
    }
    return points.length === 4 ? clipSegment(points[0], points[1], points[2], points[3]) : null;
}

function clipSegment (startU: number, startV: number, endU: number, endV: number): Segment | null {
    const deltaU = endU - startU;
    const deltaV = endV - startV;
    let first = 0;
    let last = 1;
    for (let axis = 0; axis < 2; ++axis) {
        const start = axis === 0 ? startU : startV;
        const delta = axis === 0 ? deltaU : deltaV;
        if (Math.abs(delta) <= uvEpsilon) {
            if (start < -uvEpsilon || start > 1 + uvEpsilon) return null;
            continue;
        }
        const a = -start / delta;
        const b = (1 - start) / delta;
        first = Math.max(first, Math.min(a, b));
        last = Math.min(last, Math.max(a, b));
    }
    if ((last - first) * Math.hypot(deltaU, deltaV) <= uvEpsilon) return null;
    const clampUV = (value: number): number => Math.max(0, Math.min(1, value));
    return [
        clampUV(startU + deltaU * first), clampUV(startV + deltaV * first),
        clampUV(startU + deltaU * last), clampUV(startV + deltaV * last),
    ];
}

function joinCollinearSegments (segments: Segment[], incoming: Segment): void {
    let index = 0;
    while (index < segments.length) {
        const [startU, startV, endU, endV] = incoming;
        const length = Math.hypot(endU - startU, endV - startV);
        if (length <= uvEpsilon) return;
        const u = (endU - startU) / length;
        const v = (endV - startV) / length;
        const [otherStartU, otherStartV, otherEndU, otherEndV] = segments[index];
        const aU = otherStartU - startU;
        const aV = otherStartV - startV;
        const bU = otherEndU - startU;
        const bV = otherEndV - startV;
        const a = u * aU + v * aV;
        const b = u * bU + v * bV;
        const min = Math.min(a, b);
        const max = Math.max(a, b);
        if (Math.abs(u * aV - v * aU) > uvEpsilon || Math.abs(u * bV - v * bU) > uvEpsilon
            || max < -uvEpsilon || min > length + uvEpsilon) {
            ++index;
            continue;
        }
        if (min < 0) {
            incoming[0] = a < b ? otherStartU : otherEndU;
            incoming[1] = a < b ? otherStartV : otherEndV;
        }
        if (max > length) {
            incoming[2] = a > b ? otherStartU : otherEndU;
            incoming[3] = a > b ? otherStartV : otherEndV;
        }
        segments.splice(index, 1);
        index = 0;
    }
    if (Math.hypot(incoming[2] - incoming[0], incoming[3] - incoming[1]) > uvEpsilon) segments.push(incoming);
}
