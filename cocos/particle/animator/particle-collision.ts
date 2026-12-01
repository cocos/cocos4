import { ccclass, range, type, editable, serializable } from 'cc.decorator';
import { CCInteger, geometry, Mat4, Vec2, Vec3 } from '../../core';
import type { PhysicsSystem } from '../../physics/framework/physics-system';
import type { Particle } from '../particle';

const ray = new geometry.Ray();
const queryRay = new geometry.Ray();
// Bullet can miss convex surfaces when the segment starts within its ray-test tolerance.
const queryPadding = 0.01;
const normal = new Vec3();
const velocity = new Vec3();
const incoming = new Vec3();
const planeContact = new Vec3();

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

    /** Integrate a point particle up to the first impact, then advance with its reflected velocity. */
    public move (p: Particle, dt: number, world: Mat4 | null, inverse: Mat4, physics?: PhysicsSystem): void {
        if (world) {
            Vec3.transformMat4(ray.o, p.position, world);
            Vec3.transformMat4Normal(velocity, p.ultimateVelocity, world);
        } else {
            ray.o.set(p.position);
            velocity.set(p.ultimateVelocity);
        }
        const speed = velocity.length();
        const travel = speed * dt;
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
                if (physics.raycastClosest(queryRay, this.collisionMask, distance + 2 * queryPadding, false)) {
                    const result = physics.raycastClosestResult;
                    const hitDistance = result.distance - queryPadding;
                    if (hitDistance <= distance && Vec3.dot(result.hitNormal, ray.d) < 0) {
                        distance = Math.max(0, hitDistance);
                        Vec3.normalize(normal, result.hitNormal);
                        correction = Math.max(0, hitDistance * Vec3.dot(normal, ray.d));
                        hit = true;
                    }
                }
            }
        }
        if (!hit) {
            Vec3.scaleAndAdd(p.position, p.position, p.ultimateVelocity, dt);
            return;
        }
        incoming.set(p.ultimateVelocity);
        Vec3.scaleAndAdd(ray.o, ray.o, ray.d, distance);
        Vec3.scaleAndAdd(ray.o, ray.o, normal, correction + 1e-5);
        const bounce = Math.min(1, Math.max(0, this.restitution));
        Vec3.scaleAndAdd(velocity, velocity, normal, -(1 + bounce) * Vec3.dot(velocity, normal));
        Vec3.scaleAndAdd(ray.o, ray.o, velocity, Math.max(0, dt - distance / speed));
        if (world) {
            Vec3.transformMat4(p.position, ray.o, inverse);
            Vec3.transformMat4Normal(p.ultimateVelocity, velocity, inverse);
        } else {
            p.position.set(ray.o);
            p.ultimateVelocity.set(velocity);
        }
        // Persist the collision impulse while retaining velocity supplied by animation modules.
        Vec3.subtract(incoming, p.ultimateVelocity, incoming);
        Vec3.add(p.velocity, p.velocity, incoming);
    }
}
