/**
 * Slab test on a clipped ray. A zero reciprocal denotes an axis-parallel ray.
 * Offsets let the Worker use node-local bounds and the receiver use a flat array.
 */
export function intersectsRayBounds (
    origin: readonly number[],
    inverse: readonly number[],
    bounds: ArrayLike<number>,
    offset: number,
    entry: number,
    exit: number,
): boolean {
    for (let axis = 0; axis < 3; ++axis) {
        const coordinate = origin[axis];
        const scale = inverse[axis];
        const min = bounds[offset + axis];
        const max = bounds[offset + axis + 3];
        if (!scale) {
            if (coordinate < min || coordinate > max) return false;
            continue;
        }
        const a = (min - coordinate) * scale;
        const b = (max - coordinate) * scale;
        entry = Math.max(entry, Math.min(a, b));
        exit = Math.min(exit, Math.max(a, b));
        if (entry > exit) return false;
    }
    return true;
}

/**
 * Double-sided Möller–Trumbore test. Returns the signed parameter along direction,
 * or Infinity on a miss. The caller clips it to its ray or open segment interval.
 * Receiver triangles store the origin and both edges in the same array.
 */
export function rayTriangleParameter (
    origin: readonly number[],
    direction: readonly number[],
    positions: Float32Array,
    offset: number,
    edges: Float32Array,
    edgeOffset: number,
): number {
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

export function intersectsSegmentTriangle (
    origin: readonly number[],
    direction: readonly number[],
    positions: Float32Array,
    offset: number,
    edges: Float32Array,
    edgeOffset: number,
    epsilon: number,
): boolean {
    const t = rayTriangleParameter(origin, direction, positions, offset, edges, edgeOffset);
    return t > epsilon && t < 1 - epsilon;
}
