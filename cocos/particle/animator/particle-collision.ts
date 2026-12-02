import { ccclass, range, type, editable, serializable } from 'cc.decorator';
import { CCInteger, geometry, Mat4, Vec2, Vec3 } from '../../core';
import type { PhysicsRayResult } from '../../physics/framework/physics-ray-result';
import type { PhysicsSystem } from '../../physics/framework/physics-system';
import type { Particle } from '../particle';

const ray = new geometry.Ray();
const queryRay = new geometry.Ray();
// Bullet can miss convex surfaces when the segment starts within its ray-test tolerance.
const queryPadding = 0.01;
const normal = new Vec3();
const velocity = new Vec3();
const physicalVelocity = new Vec3();
const incoming = new Vec3();
const planeContact = new Vec3();

const hitNormal = new Vec3();
const axis = new Vec3();

function particleHitNormal (result: PhysicsRayResult): Vec3 {
    if (result.hitNormal.lengthSqr()) return result.hitNormal;
    const surface: unknown = result.collider.shape?.impl;
    if (!(surface instanceof geometry.Sphere || surface instanceof geometry.OBB || surface instanceof geometry.Capsule)) return result.hitNormal;
    const hitPoint = result.hitPoint;
    Vec3.subtract(hitNormal, hitPoint, surface.center);
    if (surface instanceof geometry.OBB) {
        // Project onto the box axes and select the face nearest the intersection.
        const m = surface.orientation;
        const { x, y, z } = hitNormal;
        const px = x * m.m00 + y * m.m01 + z * m.m02;
        const py = x * m.m03 + y * m.m04 + z * m.m05;
        const pz = x * m.m06 + y * m.m07 + z * m.m08;
        const extent = surface.halfExtents;
        const dx = Math.abs(Math.abs(px) - Math.abs(extent.x));
        const dy = Math.abs(Math.abs(py) - Math.abs(extent.y));
        const dz = Math.abs(Math.abs(pz) - Math.abs(extent.z));
        if (dx <= dy && dx <= dz) {
            hitNormal.set(m.m00, m.m01, m.m02).multiplyScalar(px < 0 ? -1 : 1);
        } else if (dy <= dz) {
            hitNormal.set(m.m03, m.m04, m.m05).multiplyScalar(py < 0 ? -1 : 1);
        } else {
            hitNormal.set(m.m06, m.m07, m.m08).multiplyScalar(pz < 0 ? -1 : 1);
        }
    } else if (surface instanceof geometry.Capsule) {
        Vec3.subtract(axis, surface.ellipseCenter1, surface.ellipseCenter0);
        Vec3.subtract(hitNormal, hitPoint, surface.ellipseCenter0);
        const lengthSqr = axis.lengthSqr();
        if (lengthSqr > 0) {
            const t = Math.max(0, Math.min(1, Vec3.dot(axis, hitNormal) / lengthSqr));
            Vec3.scaleAndAdd(hitNormal, hitNormal, axis, -t);
        }
    }
    return hitNormal.normalize();
}
@ccclass('cc.ParticleCollisionModule')
export class ParticleCollisionModule {
    @editable
    @serializable
    public enable = false;

    @editable
    @serializable
    public usePlane = true;

    /** World-space normal pointing toward the allowed side of the plane. */
    @type(Vec3)
    public planeNormal = new Vec3(0, 1, 0);

    /** Signed distance from the world origin along the normalized plane normal. */
    @editable
    @serializable
    public planeDistance = 0;

    /** Width and depth around the projection of the world origin onto the plane.
     * Nonpositive dimensions are unbounded. Depth follows projected world Z (world Y at the poles).
     */
    @type(Vec2)
    public planeSize = new Vec2();

    @editable
    @serializable
    public useColliders = false;

    @type(CCInteger)
    public collisionMask = -1;

    @range([0, 1, 0.01])
    @editable
    @serializable
    public restitution = 0.5;

    private readonly _normal = new Vec3();

    private readonly _widthAxis = new Vec3();
    private readonly _depthAxis = new Vec3();

    public prepare (): void {
        Vec3.normalize(this._normal, this.planeNormal);
        if (this.usePlane && (this.planeSize.x > 0 || this.planeSize.y > 0)) {
            const reference = Math.abs(this._normal.z) > 0.999999 ? Vec3.UNIT_Y : Vec3.UNIT_Z;
            Vec3.cross(this._widthAxis, this._normal, reference);
            this._widthAxis.normalize();
            Vec3.cross(this._depthAxis, this._widthAxis, this._normal);
        }
    }

    private acceptsPlaneHit (height: number, distance: number): boolean {
        const { x: width, y: depth } = this.planeSize;
        if (width <= 0 && depth <= 0) return true;
        // A particle that already fell past an edge must not snap back up through the surface.
        if (height < -1e-6) return false;
        Vec3.scaleAndAdd(planeContact, ray.o, ray.d, distance);
        return (width <= 0 || Math.abs(Vec3.dot(planeContact, this._widthAxis)) <= width * 0.5 + 1e-6)
            && (depth <= 0 || Math.abs(Vec3.dot(planeContact, this._depthAxis)) <= depth * 0.5 + 1e-6);
    }

    /** Sweep the frame displacement, including offsets applied by animation modules. */
    public move (
        p: Particle,
        dt: number,
        world: Mat4 | null,
        inverse: Mat4,
        physics?: PhysicsSystem,
        frameStart?: Vec3,
        onImpact?: (particle: Particle, worldPosition: Vec3) => void,
    ): void {
        if (dt <= 0) return;
        const start = frameStart ?? p.position;
        incoming.set(p.ultimateVelocity);
        Vec3.subtract(velocity, p.position, start);
        Vec3.scaleAndAdd(velocity, incoming, velocity, 1 / dt);
        physicalVelocity.set(incoming);
        ray.o.set(start);
        if (world) {
            Vec3.transformMat4(ray.o, ray.o, world);
            Vec3.transformMat4Normal(velocity, velocity, world);
            Vec3.transformMat4Normal(physicalVelocity, physicalVelocity, world);
        }
        let remaining = dt;
        const bounce = 1 + Math.min(1, Math.max(0, this.restitution));
        for (let impact = 0; impact < 4 && remaining > 0; ++impact) {
            const speed = velocity.length();
            if (!speed) break;
            const travel = speed * remaining;
            const distance = this.sweep(travel, speed, physics);
            if (distance < 0) {
                if (!impact) {
                    Vec3.scaleAndAdd(p.position, p.position, incoming, dt);
                    return;
                }
                Vec3.scaleAndAdd(ray.o, ray.o, velocity, remaining);
                break;
            }
            onImpact?.(p, ray.o);
            remaining = Math.max(0, remaining - distance / speed);
            Vec3.scaleAndAdd(velocity, velocity, normal, -bounce * Vec3.dot(velocity, normal));
            // Noise contributes displacement only. Persist the impulse on the physical velocity.
            const inward = Math.min(0, Vec3.dot(physicalVelocity, normal));
            Vec3.scaleAndAdd(physicalVelocity, physicalVelocity, normal, -bounce * inward);
        }
        if (world) {
            Vec3.transformMat4(p.position, ray.o, inverse);
            Vec3.transformMat4Normal(physicalVelocity, physicalVelocity, inverse);
        } else {
            p.position.set(ray.o);
        }
        p.setEffectiveVelocity(physicalVelocity);
    }

    private sweep (travel: number, speed: number, physics?: PhysicsSystem): number {
        let distance = travel;
        let correction = 0;
        let hit = false;
        if (travel > 0) {
            Vec3.multiplyScalar(ray.d, velocity, 1 / speed);
            const approach = Vec3.dot(this._normal, ray.d);
            if (this.usePlane && approach < 0) {
                const height = Vec3.dot(this._normal, ray.o) - this.planeDistance;
                if (height + approach * travel <= 0 && this.acceptsPlaneHit(height, Math.max(0, -height / approach))) {
                    distance = Math.max(0, -height / approach);
                    correction = Math.max(0, -height);
                    normal.set(this._normal);
                    hit = true;
                }
            }
            if (physics && distance > 0) {
                queryRay.d.set(ray.d);
                Vec3.scaleAndAdd(queryRay.o, ray.o, ray.d, -queryPadding);
                const maxDistance = distance + 2 * queryPadding;
                if (physics.raycastClosest(queryRay, this.collisionMask, maxDistance, false)) {
                    let result = physics.raycastClosestResult;
                    // Builtin includes triggers even when queryTrigger is false.
                    if (result.collider.isTrigger) {
                        let nearest = Infinity;
                        if (physics.raycast(queryRay, this.collisionMask, maxDistance, false)) {
                            for (const candidate of physics.raycastResults) {
                                if (!candidate.collider.isTrigger && candidate.distance < nearest) {
                                    result = candidate;
                                    nearest = candidate.distance;
                                }
                            }
                        }
                    }
                    const hitDistance = result.distance - queryPadding;
                    const surfaceNormal = particleHitNormal(result);
                    if (!result.collider.isTrigger && hitDistance <= distance && Vec3.dot(surfaceNormal, ray.d) < 0) {
                        distance = Math.max(0, hitDistance);
                        Vec3.normalize(normal, surfaceNormal);
                        correction = Math.max(0, hitDistance * Vec3.dot(normal, ray.d));
                        hit = true;
                    }
                }
            }
        }
        if (!hit) return -1;
        Vec3.scaleAndAdd(ray.o, ray.o, ray.d, distance);
        Vec3.scaleAndAdd(ray.o, ray.o, normal, correction + 1e-5);
        return distance;
    }
}
