import { geometry, Mat4, Vec3 } from '../../core';

const axes = ['x', 'y', 'z'] as const;
const receiverBias = 0.035;
const normalTolerance = 1e-4;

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
