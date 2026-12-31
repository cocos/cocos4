import { geometry, Rect, Vec2, Vec3 } from '../../core';
import type { BoxCollider2D } from '../../physics-2d/framework/components/colliders/box-collider-2d';
import type { CircleCollider2D } from '../../physics-2d/framework/components/colliders/circle-collider-2d';
import type { Collider2D } from '../../physics-2d/framework/components/colliders/collider-2d';
import type { PolygonCollider2D } from '../../physics-2d/framework/components/colliders/polygon-collider-2d';

interface SweepHit {
    distance: number;
    correction: number;
    normal: Vec3;
    point: Vec3;
}

const bounds = new Rect();
const polygonRay = new geometry.Ray();

export function getSweepBounds2D (ray: geometry.Ray, travel: number, radius: number): Rect {
    const dx = ray.d.x * travel;
    const dy = ray.d.y * travel;
    // Even a point moving along one axis needs a non-empty query rectangle.
    const padding = radius + 1e-5;
    bounds.set(
        ray.o.x + Math.min(0, dx) - padding,
        ray.o.y + Math.min(0, dy) - padding,
        Math.abs(dx) + 2 * padding,
        Math.abs(dy) + 2 * padding,
    );
    return bounds;
}

function sweepCircle (out: SweepHit, ray: geometry.Ray, travel: number, center: Readonly<Vec2>, radius: number): boolean {
    const x = ray.o.x - center.x;
    const y = ray.o.y - center.y;
    const dx = ray.d.x;
    const dy = ray.d.y;
    const approach = x * dx + y * dy;
    if (approach >= 0) return false;
    // Keep the full 3D ray parameter so particles retain their Z motion.
    const speedSqr = dx * dx + dy * dy;
    const discriminant = approach * approach - speedSqr * (x * x + y * y - radius * radius);
    if (discriminant <= 0) return false;
    const t = Math.max(0, (-approach - Math.sqrt(discriminant)) / speedSqr);
    if (t > travel) return false;
    out.distance = t;
    out.normal.set(x + t * dx, y + t * dy, 0);
    out.correction = Math.max(0, radius - out.normal.length());
    out.normal.normalize();
    return true;
}

/** Sweep a disc against a polygon expanded by the particle radius, including rounded corners. */
function sweepPolygon (out: SweepHit, ray: geometry.Ray, travel: number, points: readonly Readonly<Vec2>[], radius: number): boolean {
    let area = 0;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        area += Vec2.cross(points[j], points[i]);
    }
    const winding = Math.sign(area);
    let hit = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const a = points[j];
        const b = points[i];
        if (radius && sweepCircle(out, ray, travel, a, radius)) {
            travel = out.distance;
            hit = true;
        }
        const x = b.x - a.x;
        const y = b.y - a.y;
        const lengthSqr = x * x + y * y;
        if (!lengthSqr) continue;
        const scale = winding / Math.sqrt(lengthSqr);
        const nx = scale * y;
        const ny = -scale * x;
        const approach = ray.d.x * nx + ray.d.y * ny;
        if (approach >= 0) continue;
        const ox = ray.o.x - a.x;
        const oy = ray.o.y - a.y;
        const height = ox * nx + oy * ny;
        if (height < -1e-6) continue;
        const t = Math.max(0, (radius - height) / approach);
        if (t > travel) continue;
        const along = (ox + t * ray.d.x) * x + (oy + t * ray.d.y) * y;
        if (along < 0 || along > lengthSqr) continue;
        travel = t;
        out.distance = t;
        out.normal.set(nx, ny, 0);
        out.correction = Math.max(0, radius - height);
        hit = true;
    }
    return hit;
}

export function sweepCollider2D (out: SweepHit, collider: Collider2D, ray: geometry.Ray, travel: number, radius: number, box2D = false): boolean {
    const shape = collider as CircleCollider2D | BoxCollider2D | PolygonCollider2D;
    let testRay = ray;
    if (box2D && 'points' in shape && (shape.offset.x || shape.offset.y)
        && (!shape.attachedRigidBody || shape.attachedRigidBody.node === shape.node)) {
        // Box2D includes the polygon offset in worldPoints only for cross-node attachments.
        // Shift the query, keeping the shared vertices and the reported contact in world space.
        const { x, y } = shape.offset;
        const m = shape.node.worldMatrix;
        testRay = geometry.Ray.copy(polygonRay, ray);
        testRay.o.x -= m.m00 * x + m.m04 * y;
        testRay.o.y -= m.m01 * x + m.m05 * y;
    }
    const hit = 'worldRadius' in shape
        ? sweepCircle(out, ray, travel, shape.worldPosition, shape.worldRadius + radius)
        : 'worldPoints' in shape && sweepPolygon(out, testRay, travel, shape.worldPoints, radius);
    if (hit) {
        Vec3.scaleAndAdd(out.point, ray.o, ray.d, out.distance);
        Vec3.scaleAndAdd(out.point, out.point, out.normal, out.correction - radius);
    }
    return hit;
}
