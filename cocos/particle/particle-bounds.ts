import { geometry, Mat4, RealCurve, RealInterpolationMode, Vec3 } from '../core';
import CurveRange, { Mode } from './animator/curve-range';
import { ParticleRenderMode, ParticleSpace } from './enum';
import type { ParticleSystem } from './particle-system';

const inverse = new Mat4();
const planeTransform = new Mat4();
const planeNormal = new Vec3();
const planePoint = new Vec3();

/** Include the instantaneous correction of event origins behind an infinite world-space plane.
 * The input box contains world-axis offsets relative to this emitter's node. */
export function includeParticlePlaneProjection (min: Vec3, max: Vec3, ps: ParticleSystem, emitter: geometry.AABB, hasAnimation: boolean): void {
    const collision = ps.collisionModule;
    // A finite plane rejects particles already behind its surface.
    if (!collision.enable || !collision.usePlane || collision.planeSize.x > 0 || collision.planeSize.y > 0) return;
    if (!hasAnimation && ps.startSpeed.isZero() && ps.gravityModifier.isZero()) return;

    const n = Vec3.normalize(planeNormal, collision.planeNormal);
    // An offset shape is transformed by the emitter even when born at an event.
    const shape = ps._shapeModule;
    const origin = shape?.enable
        ? Vec3.transformMat4(planePoint, shape.position, ps.getParticleWorldMatrix(planeTransform))
        : ps.node.worldPosition;
    let distance = collision.planeDistance + maxCollisionRadius(ps) - Vec3.dot(n, origin);
    if (distance > 0) {
        // A sample at the node may already have been pushed onto the plane.
        // In that case only add the extra penetration caused by the event offset.
        Vec3.scaleAndAdd(planePoint, origin, n, distance).subtract(emitter.center);
        const ext = emitter.halfExtents;
        if (Math.abs(planePoint.x) <= ext.x && Math.abs(planePoint.y) <= ext.y && Math.abs(planePoint.z) <= ext.z) distance = 0;
    }
    const depth = distance - n.x * (n.x < 0 ? max.x : min.x)
        - n.y * (n.y < 0 ? max.y : min.y) - n.z * (n.z < 0 ? max.z : min.z);
    if (depth <= 0) return;
    // For each axis, projection moves the far face most at the corner nearest
    // the plane's negative side on the other two axes.
    const dx = n.x * Math.max(0, depth - Math.abs(n.x) * (max.x - min.x));
    const dy = n.y * Math.max(0, depth - Math.abs(n.y) * (max.y - min.y));
    const dz = n.z * Math.max(0, depth - Math.abs(n.z) * (max.z - min.z));
    min.add3f(Math.min(0, dx), Math.min(0, dy), Math.min(0, dz));
    max.add3f(Math.max(0, dx), Math.max(0, dy), Math.max(0, dz));
}

// Include cubic control points, since the value can overshoot both keys.
function curveMagnitude (curve: RealCurve): number {
    let peak = Math.max(Math.abs(curve.evaluate(0)), Math.abs(curve.evaluate(1)));
    for (let i = 0; i < curve.keyFramesCount; ++i) {
        const a = curve.getKeyframeValue(i);
        peak = Math.max(peak, Math.abs(a.value));
        if (i + 1 < curve.keyFramesCount && a.interpolationMode === RealInterpolationMode.CUBIC) {
            const b = curve.getKeyframeValue(i + 1);
            const span = (curve.getKeyframeTime(i + 1) - curve.getKeyframeTime(i)) / 3;
            peak = Math.max(
                peak,
                Math.abs(a.value) + Math.max(Math.abs(a.rightTangent) * span, a.rightTangentWeight),
                Math.abs(b.value) + Math.max(Math.abs(b.leftTangent) * span, b.leftTangentWeight),
            );
        }
    }
    return peak;
}

function magnitude (range: CurveRange): number {
    switch (range.mode) {
    case Mode.TwoConstants:
        return Math.max(Math.abs(range.constantMin), Math.abs(range.constantMax));
    case Mode.Curve:
        return Math.abs(range.multiplier) * curveMagnitude(range.spline);
    case Mode.TwoCurves:
        return Math.abs(range.multiplier) * Math.max(curveMagnitude(range.splineMin), curveMagnitude(range.splineMax));
    default:
        return Math.abs(range.constant);
    }
}

// An event can spawn a particle already overlapping the plane. Bound its
// initial correction using the largest rendered size over its lifetime.
function maxCollisionRadius (ps: ParticleSystem): number {
    const { radiusScale } = ps.collisionModule;
    if (!(radiusScale > 0)) return 0;
    const scale = ps.scaleSpace === ParticleSpace.Local ? ps.node.scale : ps.node.worldScale;
    const size = ps._sizeOvertimeModule;
    const width = magnitude(ps.startSizeX);
    let x = width * Math.abs(scale.x);
    let y = (ps.startSize3D ? magnitude(ps.startSizeY) : width) * Math.abs(scale.y);
    let z = ps.renderer.renderMode === ParticleRenderMode.Mesh ? (ps.startSize3D ? magnitude(ps.startSizeZ) : 1) * Math.abs(scale.z) : 0;
    if (size?.enable && size.separateAxes) {
        x *= magnitude(size.x);
        y *= magnitude(size.y);
        z *= magnitude(size.z);
    }
    const multiplier = size?.enable && !size.separateAxes ? magnitude(size.size) : 1;
    return 0.5 * radiusScale * Math.max(x, y, z) * multiplier;
}

export function getParticleMeshExtent (ps: ParticleSystem): number {
    const info = ps.processor.getInfo();
    if (info.renderMode !== ParticleRenderMode.Mesh) return 1;
    const { minPosition: min, maxPosition: max } = info.mesh?.struct ?? {};
    return min && max ? 0.5 * Math.max(max.x - min.x, max.y - min.y, max.z - min.z) : 1;
}

// Bound the stretch of a velocity in any direction, including parent shear.
// The largest absolute row sum of M^T M bounds its largest eigenvalue.
function maxStretch (m: Mat4): number {
    const { m00: a, m01: b, m02: c, m04: d, m05: e, m06: f, m08: g, m09: h, m10: i } = m;
    const xy = Math.abs(a * d + b * e + c * f);
    const yz = Math.abs(d * g + e * h + f * i);
    const zx = Math.abs(g * a + h * b + i * c);
    return Math.sqrt(Math.max(a * a + b * b + c * c + xy + zx, d * d + e * e + f * f + xy + yz, g * g + h * h + i * i + yz + zx));
}

/**
 * A sub-emitter can start anywhere in its parent's bounds. Two trajectories
 * may accelerate in opposite directions, or only one may hit a surface.
 * The longest semi-implicit Euler step can displace a particle by a*T*T.
 */
export function getParticlePadding (
    out: Vec3,
    lifetime: number,
    world: Mat4,
    ps?: ParticleSystem,
    field = ps?._forceFieldModule,
): Vec3 {
    const collision = ps?.collisionModule;
    const reflect = collision?.enable && (collision.usePlane || collision.useColliders);
    const active = field?.enable && field.hasVolume;
    if (!active && !reflect) return out.set(0, 0, 0);

    let speed = 0;
    let steer = false;
    const fieldDrag = !!active && magnitude(field.drag) > 0;
    const simulationSpace = ps?.simulationSpace ?? ParticleSpace.World;
    const simLocal = simulationSpace !== ParticleSpace.World;
    // ForceFieldModule.update evaluates mismatched Local/Custom pairs in world space.
    const fieldLocal = active && (simLocal ? field.space === simulationSpace : field.space !== ParticleSpace.World);
    if (active) {
        const direction = Math.hypot(magnitude(field.directionX), magnitude(field.directionY), magnitude(field.directionZ));
        speed = (magnitude(field.gravity) + direction) * lifetime;
        const rotation = magnitude(field.rotationAttraction) > 0;
        const vector = field.volumeTexture && magnitude(field.vectorFieldAttraction) > 0;
        if (rotation) speed += magnitude(field.rotationSpeed);
        if (vector) speed += Math.sqrt(3) * magnitude(field.vectorFieldSpeed);
        steer = rotation || !!vector || fieldDrag;
    }

    const velocity = ps?._velocityOvertimeModule;
    const multiplier = velocity?.enable ? magnitude(velocity.speedModifier) : 1;
    const travel = 2 * lifetime * multiplier;
    if (ps && (steer || reflect)) {
        let incoming = magnitude(ps.startSpeed) + 9.8 * lifetime * magnitude(ps.gravityModifier);
        const force = ps._forceOvertimeModule;
        if (force?.enable) incoming += lifetime * Math.hypot(magnitude(force.x), magnitude(force.y), magnitude(force.z));
        // Drag, limits and impacts all persist changes to the composed velocity.
        if (velocity?.enable && (fieldDrag || reflect || ps._limitVelocityOvertimeModule?.enable)) {
            incoming += Math.hypot(magnitude(velocity.x), magnitude(velocity.y), magnitude(velocity.z));
        }
        if (reflect) {
            // Reflection is in world space and can turn motion along a large
            // local scale axis into motion along a small one.
            const scale = simLocal || fieldLocal ? maxStretch(world) : 1;
            const distance = travel * (speed * (fieldLocal ? scale : 1) + incoming * (simLocal ? scale : 1));
            return out.set(distance, distance, distance);
        }
        if (simLocal !== fieldLocal) incoming *= maxStretch(simLocal ? world : Mat4.invert(inverse, world));
        speed += incoming;
    }

    const distance = speed * travel;
    if (!fieldLocal) return out.set(distance, distance, distance);
    // Row lengths project a local-space sphere onto the three world axes.
    return out.set(
        Math.hypot(world.m00, world.m04, world.m08) * distance,
        Math.hypot(world.m01, world.m05, world.m09) * distance,
        Math.hypot(world.m02, world.m06, world.m10) * distance,
    );
}
