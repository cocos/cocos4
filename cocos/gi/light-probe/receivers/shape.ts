import type { geometry, Mat4 } from '../../../core';
import { Vec3 } from '../../../core/math/vec3';
import { PROBE_SURFACE_GRID_SIZE as gridSize } from './settings';

const axes = ['x', 'y', 'z'] as const;
const receiverBias = 0.035;
const normalTolerance = 1e-4;
const planeTolerance = 0.0001;
export const LARGE_RECEIVER_EXTENT = 5;

/** Recognize flat outward box faces from their vertex attributes. Each face must include all four corners. */
export function getNeuralReceiverBox (
    bounds: geometry.AABB,
    positions: ArrayLike<number>,
    normals: ArrayLike<number>,
): geometry.AABB | null {
    if (positions.length !== normals.length || positions.length < 72 || positions.length % 3) return null;
    const center = axes.map((axis) => bounds.center[axis]);
    const extents = axes.map((axis) => bounds.halfExtents[axis]);
    if (center.some((value) => !Number.isFinite(value)) || extents.some((value) => !Number.isFinite(value) || value <= 1e-5)) return null;
    const tolerance = extents.map((extent) => Math.max(1e-6, extent * 1e-5));
    const corners = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < positions.length; i += 3) {
        const faceAxis = axes.findIndex((_, axis) => Math.abs(Math.abs(normals[i + axis]) - 1) <= normalTolerance);
        if (faceAxis < 0) return null;
        const faceSign = Math.sign(normals[i + faceAxis]);
        const uAxis = (faceAxis + 1) % 3;
        const vAxis = (faceAxis + 2) % 3;
        if (!(Math.abs(normals[i + uAxis]) <= normalTolerance && Math.abs(normals[i + vAxis]) <= normalTolerance)) return null;

        const facePosition = positions[i + faceAxis] - center[faceAxis];
        const u = positions[i + uAxis] - center[uAxis];
        const v = positions[i + vAxis] - center[vAxis];
        if (!(Math.abs(facePosition - extents[faceAxis] * faceSign) <= tolerance[faceAxis]
            && Math.abs(u) <= extents[uAxis] + tolerance[uAxis] && Math.abs(v) <= extents[vAxis] + tolerance[vAxis])) return null;
        if (Math.abs(Math.abs(u) - extents[uAxis]) <= tolerance[uAxis] && Math.abs(Math.abs(v) - extents[vAxis]) <= tolerance[vAxis]) {
            const corner = (u > 0 ? 1 : 0) + (v > 0 ? 2 : 0);
            corners[faceAxis * 2 + (faceSign > 0 ? 1 : 0)] |= 1 << corner;
        }
    }
    return corners.every((mask) => mask === 0b1111) ? bounds.clone() : null;
}

export interface NeuralBoxSamples {
    /** Exterior face centers in X−, X+, Y−, Y+, Z−, Z+ order. */
    readonly points: Vec3[];
    /** Three vec4 rows that transform world positions to box coordinates in [0, 1]. */
    readonly projection: Float32Array;
}

export function makeNeuralBoxSamples (box: geometry.AABB, world: Mat4): NeuralBoxSamples | null {
    const center = Vec3.transformMat4(new Vec3(), box.center, world);
    const edges = axes.map((axis) => {
        const local = new Vec3();
        local[axis] = 2 * box.halfExtents[axis];
        return Vec3.transformMat4Normal(new Vec3(), local, world);
    });
    const [x, y, z] = edges;
    const rows = [Vec3.cross(new Vec3(), y, z), Vec3.cross(new Vec3(), z, x), Vec3.cross(new Vec3(), x, y)];
    const determinant = Vec3.dot(x, rows[0]);
    const axisLengthProduct = x.length() * y.length() * z.length();
    if (!Number.isFinite(center.lengthSqr()) || !Number.isFinite(determinant)
        || !(Math.abs(determinant) > axisLengthProduct * 1e-6)) return null;

    const points: Vec3[] = [];
    const projection = new Float32Array(12);
    for (const [axis, row] of rows.entries()) {
        row.multiplyScalar(1 / determinant);
        const offset = axis * 4;
        Vec3.toArray(projection, row, offset);
        projection[offset + 3] = 0.5 - Vec3.dot(row, center);
        // The inverse transform rows are also the face normals, including shear and reflections.
        const outward = row.normalize();
        const edge = edges[axis];
        const negativeFace = Vec3.scaleAndAdd(new Vec3(), center, edge, -0.5);
        const positiveFace = Vec3.scaleAndAdd(new Vec3(), center, edge, 0.5);
        points.push(Vec3.scaleAndAdd(negativeFace, negativeFace, outward, -receiverBias));
        points.push(Vec3.scaleAndAdd(positiveFace, positiveFace, outward, receiverBias));
    }
    return projection.every(Number.isFinite) ? { points, projection } : null;
}

export interface NeuralSurfacePlane {
    readonly center: Vec3;
    readonly halfExtents: Vec3;
    readonly normalAxis: number;
    readonly side: number;
}

/** Without a visibility field, only broad planes justify sampling beyond the model center. */
export function isLargeNeuralPlane (bounds: geometry.AABB, scale: Readonly<Vec3>): boolean {
    const h = bounds.halfExtents;
    return Math.min(h.x, h.y, h.z) < planeTolerance
        && 2 * Math.max(Math.abs(h.x * scale.x), Math.abs(h.y * scale.y), Math.abs(h.z * scale.z)) >= LARGE_RECEIVER_EXTENT;
}

/** Use spatial sampling only for a plane whose vertices agree on the receiving side. */
export function getNeuralSurfacePlane (bounds: geometry.AABB, normals: ArrayLike<number>): NeuralSurfacePlane | null {
    const h = bounds.halfExtents;
    const thinAxis = axes.findIndex((axis) => h[axis] < planeTolerance);
    if (thinAxis < 0 || !normals.length || axes.some((axis, i) => i !== thinAxis && h[axis] < 0.001)) return null;

    const side = Math.sign(normals[thinAxis]);
    if (!side) return null;
    for (let i = 0; i < normals.length; i += 3) {
        if (!(normals[i + thinAxis] * side > 0.9)) return null;
    }
    return { center: bounds.center.clone(), halfExtents: h.clone(), normalAxis: thinAxis, side };
}

export interface NeuralSurfaceSamples {
    readonly points: Vec3[];
    readonly edgeU: Vec3;
    readonly edgeV: Vec3;
    readonly normal: Vec3;
    /** Rows of the world position to normalized plane transform, including the origin offset. */
    readonly projection: Float32Array;
}

/** Put shared-edge samples at the same world positions before applying the visibility bias. */
export function makeNeuralSurfaceSamples (plane: NeuralSurfacePlane, matrix: Mat4): NeuralSurfaceSamples | null {
    const { center, halfExtents, normalAxis, side } = plane;
    const x = axes[(normalAxis + 1) % 3];
    const y = axes[(normalAxis + 2) % 3];
    const localOrigin = center.clone();
    localOrigin[x] -= halfExtents[x];
    localOrigin[y] -= halfExtents[y];
    const localU = new Vec3();
    const localV = new Vec3();
    const localN = new Vec3();
    localU[x] = 2 * halfExtents[x];
    localV[y] = 2 * halfExtents[y];
    localN[axes[normalAxis]] = side;
    const origin = Vec3.transformMat4(new Vec3(), localOrigin, matrix);
    const edgeU = Vec3.transformMat4Normal(new Vec3(), localU, matrix);
    const edgeV = Vec3.transformMat4Normal(new Vec3(), localV, matrix);
    const sideDirection = Vec3.transformMat4Normal(new Vec3(), localN, matrix);

    const normal = Vec3.cross(new Vec3(), edgeU, edgeV);
    if (Vec3.lengthSqr(normal) < 1e-12 || !Vec3.lengthSqr(sideDirection)) return null;
    normal.normalize();
    if (Vec3.dot(normal, sideDirection) < 0) normal.multiplyScalar(-1);

    // The projected rows remain correct under sheared world transforms.
    const u = Vec3.cross(new Vec3(), edgeV, normal);
    const v = Vec3.cross(new Vec3(), normal, edgeU);
    u.multiplyScalar(1 / Vec3.dot(u, edgeU));
    v.multiplyScalar(1 / Vec3.dot(v, edgeV));
    const projection = new Float32Array([u.x, u.y, u.z, -Vec3.dot(u, origin), v.x, v.y, v.z, -Vec3.dot(v, origin)]);
    const sampleOrigin = Vec3.scaleAndAdd(new Vec3(), origin, normal, receiverBias);
    const points: Vec3[] = [];
    for (let row = 0; row < gridSize; ++row) {
        const rowOrigin = Vec3.scaleAndAdd(new Vec3(), sampleOrigin, edgeV, row / (gridSize - 1));
        for (let column = 0; column < gridSize; ++column) {
            points.push(Vec3.scaleAndAdd(new Vec3(), rowOrigin, edgeU, column / (gridSize - 1)));
        }
    }
    return { points, projection, edgeU, edgeV, normal };
}

/** Keep the four corners and center in the same order in the Surface Cache and the live solve. */
export function getCoarsePlanePoints (
    points: readonly Readonly<Vec3>[],
    center = Vec3.lerp(new Vec3(), points[0], points[points.length - 1], 0.5),
): readonly Readonly<Vec3>[] {
    return [points[0], points[gridSize - 1], points[points.length - gridSize], points[points.length - 1], center];
}
