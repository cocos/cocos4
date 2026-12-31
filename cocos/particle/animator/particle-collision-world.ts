import { geometry, Vec2, Vec3 } from '../../core';
import type { Collider } from '../../physics/framework/components/colliders/collider';
import type { PhysicsRayResult } from '../../physics/framework/physics-ray-result';
import type { PhysicsSystem } from '../../physics/framework/physics-system';
import type { Collider2D } from '../../physics-2d/framework/components/colliders/collider-2d';
import type { PhysicsSystem2D } from '../../physics-2d/framework/physics-system';
import { ERigidBody2DType, PhysicsGroup2D } from '../../physics-2d/framework/physics-types';
import { ParticleCollisionMode, ParticleCollisionQuality } from '../enum';
import type { ParticleCollisionModule } from './particle-collision';
import { getSweepBounds2D, sweepCollider2D } from './particle-collision-2d';

export type ParticlePhysics = PhysicsSystem | PhysicsSystem2D;
type Shape = Collider | Collider2D;
const padding = 0.01;
const query = new geometry.Ray();
const impulse = new Vec3();
const offset = new Vec3();
const impulse2D = new Vec2();
const point2D = new Vec2();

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

interface CachedPlane {
    shape: Shape;
    normal: Vec3;
    offset: number;
}

/** Per-system scratch state shared by particles during one simulation step. */
export class ParticleCollisionWorld {
    public readonly normal = new Vec3();
    public readonly point = new Vec3();
    public distance = 0;
    public correction = 0;
    private _shape: Shape | null = null;
    private readonly _shapes = new Set<Shape>();
    private readonly _cache = new Map<string, CachedPlane>();

    public prepare (): void {
        this._shapes.clear();
        this._cache.clear();
        this._shape = null;
    }

    public sweep (settings: ParticleCollisionModule, physics: ParticlePhysics, ray: geometry.Ray, travel: number, radius: number): boolean {
        this._shape = null;
        this.distance = Infinity;
        if (!settings.collidesWith || settings.maxCollisionShapes < 1 || travel <= 0) return false;
        const twoD = settings.mode === ParticleCollisionMode.Mode2D;
        const key = this._voxelKey(settings, ray.o, travel);
        const cached = key && this._cache.get(key);
        if (cached && this._sweepCached(cached, ray, travel, radius)) return true;
        const shape = twoD
            ? this._sweep2D(settings, physics as PhysicsSystem2D, ray, travel, radius)
            : this._sweep3D(settings, physics as PhysicsSystem, ray, travel, radius);
        if (!shape) return false;
        this._shape = shape;
        this._shapes.add(shape);
        if (key) {
            const stationary = 'isTrigger' in shape ? !shape.attachedRigidBody || shape.attachedRigidBody.isStatic
                : !shape.body || shape.body.type === ERigidBody2DType.Static;
            if (stationary) this._cache.set(key, { shape, normal: this.normal.clone(), offset: Vec3.dot(this.point, this.normal) });
        }
        return true;
    }

    private _voxelKey (settings: ParticleCollisionModule, origin: Vec3, travel: number): string {
        if (settings.quality === ParticleCollisionQuality.High) return '';
        // Low doubles the cell size. Long trajectories can cross unrelated surfaces, so query them directly.
        const size = Math.max(0.01, settings.voxelSize) * (settings.quality === ParticleCollisionQuality.Low ? 2 : 1);
        if (travel > size) return '';
        const z = settings.mode === ParticleCollisionMode.Mode2D ? 0 : Math.floor(origin.z / size);
        return `${Math.floor(origin.x / size)},${Math.floor(origin.y / size)},${z}`;
    }

    private _sweepCached (cached: CachedPlane, ray: geometry.Ray, travel: number, radius: number): boolean {
        const approach = Vec3.dot(cached.normal, ray.d);
        const height = Vec3.dot(cached.normal, ray.o) - cached.offset - radius;
        if (approach >= 0 || height < -1e-5 || height + travel * approach > 0) return false;
        this.normal.set(cached.normal);
        this.distance = Math.max(0, -height / approach);
        this.correction = Math.max(0, -height);
        this._shape = cached.shape;
        Vec3.scaleAndAdd(this.point, ray.o, ray.d, this.distance);
        Vec3.scaleAndAdd(this.point, this.point, this.normal, this.correction - radius);
        return true;
    }

    private _allowed (settings: ParticleCollisionModule, shape: Shape): boolean {
        return this._shapes.size < settings.maxCollisionShapes || this._shapes.has(shape);
    }

    private _sweep2D (
        settings: ParticleCollisionModule,
        physics: PhysicsSystem2D,
        ray: geometry.Ray,
        travel: number,
        radius: number,
    ): Collider2D | null {
        const backend = physics.constructor as typeof PhysicsSystem2D;
        if (backend.PHYSICS_NONE || (!ray.d.x && !ray.d.y)) return null;
        const box2D = !backend.PHYSICS_BUILTIN;
        // Builtin 2D has no raycast. All 2D backends can query bounds and expose the collider outline.
        const candidates = physics.testAABB(getSweepBounds2D(ray, travel, radius));
        let hit: Collider2D | null = null;
        for (const collider of candidates) {
            const body = collider.body;
            const group = body && collider.group === PhysicsGroup2D.DEFAULT ? body.group : collider.group;
            if (collider.sensor || !(group & settings.collidesWith)) continue;
            if (!settings.enableDynamicColliders && body && body.type !== ERigidBody2DType.Static) continue;
            if (!this._allowed(settings, collider)) continue;
            if (sweepCollider2D(this, collider, ray, Math.min(travel, this.distance), radius, box2D)) hit = collider;
        }
        return hit;
    }

    private _sweep3D (settings: ParticleCollisionModule, physics: PhysicsSystem, ray: geometry.Ray, travel: number, radius: number): Collider | null {
        const backend = physics.constructor as typeof PhysicsSystem;
        let sphere = radius > 0 && !backend.PHYSICS_BUILTIN && !backend.PHYSICS_CANNON && !!physics.sweepSphereClosest;
        let maxDistance = travel + padding;
        const mask = settings.collidesWith;
        if (sphere) {
            // Starting a sweep behind the center can put a rebounding particle back inside the collider.
            if (!physics.sweepSphereClosest(ray, radius, mask, maxDistance, false)) return null;
            // PhysX doesn't report a surface point for initial overlaps. Find the surface from the center.
            if (backend.PHYSICS_PHYSX && physics.sweepCastClosestResult.distance === 0) sphere = false;
        }
        if (!sphere) {
            // Bullet can miss a surface within its ray-test tolerance.
            query.d.set(ray.d);
            Vec3.scaleAndAdd(query.o, ray.o, ray.d, -padding);
            maxDistance += radius + padding;
            if (!physics.raycastClosest(query, mask, maxDistance, false)) return null;
        }
        const closest = sphere ? physics.sweepCastClosestResult : physics.raycastClosestResult;
        if (this._consider(settings, closest, ray, travel, radius, sphere)) return closest.collider;
        // Builtin can return triggers, and nearer dynamic bodies may have been filtered out.
        const any = sphere ? physics.sweepSphere(ray, radius, mask, maxDistance, false)
            : physics.raycast(query, mask, maxDistance, false);
        if (!any) return null;
        let nearest: Collider | null = null;
        for (const hit of sphere ? physics.sweepCastResults : physics.raycastResults) {
            if (this._consider(settings, hit, ray, travel, radius, sphere)) nearest = hit.collider;
        }
        return nearest;
    }

    private _consider (
        settings: ParticleCollisionModule,
        result: PhysicsRayResult,
        ray: geometry.Ray,
        travel: number,
        radius: number,
        sphere: boolean,
    ): boolean {
        const shape = result.collider;
        if (shape.isTrigger || !this._allowed(settings, shape)) return false;
        if (!settings.enableDynamicColliders && shape.attachedRigidBody && !shape.attachedRigidBody.isStatic) return false;
        const n = Vec3.normalize(hitNormal, particleHitNormal(result));
        const approach = Vec3.dot(n, ray.d);
        if (approach >= 0) return false;
        // Bullet reports the distance to the contact point. Recover the center from the tangent plane.
        const distance = sphere ? (Vec3.dot(result.hitPoint, n) + radius - Vec3.dot(ray.o, n)) / approach
            : result.distance - padding + radius / approach;
        if (distance > travel + 1e-6 || distance >= this.distance) return false;
        this.distance = Math.max(0, distance);
        this.normal.set(n);
        this.correction = Math.max(0, distance * approach);
        Vec3.scaleAndAdd(this.point, ray.o, ray.d, this.distance);
        Vec3.scaleAndAdd(this.point, this.point, n, this.correction - radius);
        return true;
    }

    public applyForce (settings: ParticleCollisionModule, velocity: Vec3, size: number): void {
        const shape = this._shape;
        if (!shape) return;
        const speed = settings.mode === ParticleCollisionMode.Mode2D ? Math.hypot(velocity.x, velocity.y) : velocity.length();
        if (!speed) return;
        let force = settings.colliderForce;
        if (settings.multiplyColliderForceByCollisionAngle) force *= -Vec3.dot(this.normal, velocity) / speed;
        if (settings.multiplyColliderForceByParticleSpeed) force *= speed;
        if (settings.multiplyColliderForceByParticleSize) force *= size;
        Vec3.multiplyScalar(impulse, this.normal, -force);
        if ('isTrigger' in shape) {
            const body = shape.attachedRigidBody;
            if (body?.isDynamic) body.applyImpulse(impulse, Vec3.subtract(offset, this.point, body.node.worldPosition));
        } else if (shape.body?.type === ERigidBody2DType.Dynamic) {
            shape.body.applyLinearImpulse(impulse2D.set(impulse.x, impulse.y), point2D.set(this.point.x, this.point.y), true);
        }
    }
}
