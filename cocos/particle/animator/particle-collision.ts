import { EDITOR, TEST } from 'internal:constants';
import { ccclass, editable, range, serializable, tooltip, type, visible } from 'cc.decorator';
import { CCInteger, cclegacy, clamp01, Enum, geometry, Mat4, pseudoRandom, Vec2, Vec3 } from '../../core';
import { deserializeTag, SerializationInput } from '../../core/data';
import { setPropertyEnumType } from '../../core/internal-index';
import { PhysicsGroup } from '../../physics/framework/physics-enum';
import { PhysicsGroup2D } from '../../physics-2d/framework/physics-types';
import { ParticleCollisionMode, ParticleCollisionQuality, ParticleCollisionType, ParticleModuleRandSeed, ParticleRenderMode } from '../enum';
import type { Particle } from '../particle';
import CurveRange, { Mode } from './curve-range';
import { ParticleCollisionWorld } from './particle-collision-world';
import type { ParticlePhysics } from './particle-collision-world';

const ray = new geometry.Ray();
const velocity = new Vec3();
const physicalVelocity = new Vec3();
const contact = new Vec3();
const maxImpacts = 4;
const defaultMaxKillSpeed = 10000;
const defaultMaxCollisionShapes = 256;

function worldOnly (this: ParticleCollisionModule): boolean { return this.useColliders; }
function planeOnly (this: ParticleCollisionModule): boolean { return this.usePlane; }

function reflect (v: Vec3, normal: Vec3, bounce: number, retention: number): void {
    const inward = Math.min(0, Vec3.dot(v, normal));
    Vec3.scaleAndAdd(v, v, normal, -(1 + bounce) * inward);
    v.multiplyScalar(retention);
}

/** CPU particle collision against a world-space plane or the selected physics world. */
@ccclass('cc.ParticleCollisionModule')
export class ParticleCollisionModule {
    @serializable
    private _enable = false;

    @editable
    @tooltip('i18n:collisionModule.enable')
    public get enable (): boolean { return this._enable; }
    public set enable (value: boolean) {
        // Compiled scenes assign the old public fields directly, bypassing deserializeTag.
        if (cclegacy.game?._isCloning) this._restoreLegacyDefaults();
        this._enable = value;
    }

    // The old switches can select both targets. Keep that state when re-saving an old effect.
    @serializable
    private _usePlane = false;

    @serializable
    private _useColliders = true;

    /** @deprecated Use type. Configuring the old switches first retains point collisions. */
    public get usePlane (): boolean { return this._usePlane; }
    public set usePlane (value: boolean) {
        this._restoreLegacyDefaults();
        this._usePlane = value;
    }

    /** @deprecated Use type. */
    public get useColliders (): boolean { return this._useColliders; }
    public set useColliders (value: boolean) {
        this._restoreLegacyDefaults();
        this._useColliders = value;
    }

    @type(ParticleCollisionType)
    @tooltip('i18n:collisionModule.type')
    public get type (): ParticleCollisionType {
        return this.useColliders ? ParticleCollisionType.World : ParticleCollisionType.Planes;
    }
    public set type (value: ParticleCollisionType) {
        this._targetConfigured = true;
        this._usePlane = value === ParticleCollisionType.Planes;
        this._useColliders = value === ParticleCollisionType.World;
    }

    @type(ParticleCollisionMode)
    @serializable
    @visible(worldOnly)
    @tooltip('i18n:collisionModule.mode')
    public mode = ParticleCollisionMode.Mode3D;

    /** World-space normal pointing toward the allowed side of the plane. */
    @serializable
    @visible(planeOnly)
    @tooltip('i18n:collisionModule.planeNormal')
    public planeNormal = new Vec3(0, 1, 0);

    /** Signed distance from the world origin along the normalized plane normal. */
    @serializable
    @visible(planeOnly)
    @tooltip('i18n:collisionModule.planeDistance')
    public planeDistance = 0;

    /** Width and depth about the projection of the world origin. Nonpositive dimensions are unbounded. */
    @serializable
    @visible(planeOnly)
    @tooltip('i18n:collisionModule.planeSize')
    public planeSize = new Vec2();

    @type(CurveRange)
    @serializable
    @range([0, 1, 0.01])
    @tooltip('i18n:collisionModule.dampen')
    public dampen = new CurveRange();

    @type(CurveRange)
    @serializable
    @range([0, 1, 0.01])
    @tooltip('i18n:collisionModule.bounce')
    public bounce = new CurveRange();

    @type(CurveRange)
    @serializable
    @range([0, 1, 0.01])
    @tooltip('i18n:collisionModule.lifetimeLoss')
    public lifetimeLoss = new CurveRange();

    @serializable
    @range([0, Number.POSITIVE_INFINITY, 0.01])
    @tooltip('i18n:collisionModule.minKillSpeed')
    public minKillSpeed = 0;

    @serializable
    @range([0, Number.POSITIVE_INFINITY, 0.01])
    @tooltip('i18n:collisionModule.maxKillSpeed')
    public maxKillSpeed = defaultMaxKillSpeed;

    @serializable
    @range([0, Number.POSITIVE_INFINITY, 0.01])
    @tooltip('i18n:collisionModule.radiusScale')
    public radiusScale = 1;

    @type(ParticleCollisionQuality)
    @serializable
    @visible(worldOnly)
    @tooltip('i18n:collisionModule.quality')
    public quality = ParticleCollisionQuality.High;

    @serializable
    @visible(function useCache (this: ParticleCollisionModule) {
        return this.useColliders && this.quality !== ParticleCollisionQuality.High;
    })
    @range([0.01, Number.POSITIVE_INFINITY, 0.01])
    @tooltip('i18n:collisionModule.voxelSize')
    public voxelSize = 0.5;

    @type(PhysicsGroup)
    @serializable
    @visible(worldOnly)
    @tooltip('i18n:collisionModule.collidesWith')
    public collidesWith = -1;

    @type(CCInteger)
    @serializable
    @visible(worldOnly)
    @range([0, Number.POSITIVE_INFINITY, 1])
    @tooltip('i18n:collisionModule.maxCollisionShapes')
    public maxCollisionShapes = defaultMaxCollisionShapes;

    @serializable
    @visible(worldOnly)
    @tooltip('i18n:collisionModule.enableDynamicColliders')
    public enableDynamicColliders = true;

    @serializable
    @visible(worldOnly)
    @tooltip('i18n:collisionModule.colliderForce')
    public colliderForce = 0;

    @serializable
    @visible(worldOnly)
    @tooltip('i18n:collisionModule.multiplyColliderForceByCollisionAngle')
    public multiplyColliderForceByCollisionAngle = true;

    @serializable
    @visible(worldOnly)
    @tooltip('i18n:collisionModule.multiplyColliderForceByParticleSpeed')
    public multiplyColliderForceByParticleSpeed = false;

    @serializable
    @visible(worldOnly)
    @tooltip('i18n:collisionModule.multiplyColliderForceByParticleSize')
    public multiplyColliderForceByParticleSize = false;

    @serializable
    @tooltip('i18n:collisionModule.sendCollisionMessages')
    public sendCollisionMessages = true;

    constructor () {
        this.bounce.constant = 1;
        this.lifetimeLoss.constant = 1;
        // Both backends read the same project groups. Only the active framework populates its enum.
        if ((EDITOR || TEST) && Enum.getList(PhysicsGroup2D).length > Enum.getList(PhysicsGroup).length) {
            setPropertyEnumType(this, 'collidesWith', PhysicsGroup2D);
        }
    }

    /** @deprecated Use collidesWith. */
    public get collisionMask (): number { return this.collidesWith; }
    public set collisionMask (value: number) {
        this._restoreLegacyDefaults();
        this.collidesWith = value;
    }

    /** @deprecated Use bounce. */
    public get restitution (): number { return this.bounce.constant; }
    public set restitution (value: number) {
        this._restoreLegacyDefaults();
        this.bounce.mode = Mode.Constant;
        this.bounce.constant = value;
    }

    // Preserve an explicit World selection through cloning even if it matches the initial target.
    @serializable
    private _targetConfigured = false;

    private _restoreLegacyDefaults (): void {
        if (this._targetConfigured) return;
        // A script can mix aliases with the new fields. Never reset an authored response.
        if (this.mode !== ParticleCollisionMode.Mode3D || this.radiusScale !== 1 || this.maxKillSpeed !== defaultMaxKillSpeed
            || this.maxCollisionShapes !== defaultMaxCollisionShapes || this.lifetimeLoss.mode !== Mode.Constant || this.lifetimeLoss.constant !== 1
            || this.bounce.mode !== Mode.Constant || this.bounce.constant !== 1) {
            this._targetConfigured = true;
            return;
        }
        this.type = ParticleCollisionType.Planes;
        this.bounce.constant = 0.5;
        this.radiusScale = 0;
        this.lifetimeLoss.constant = 0;
        this.maxKillSpeed = Number.MAX_VALUE;
        this.maxCollisionShapes = 0x7fffffff;
    }

    /** @internal Preserve point collisions without speed or lifetime loss on legacy effects. */
    public [deserializeTag] (input: SerializationInput): void {
        const enable = input.readProperty('enable');
        const plane = input.readProperty('usePlane');
        const colliders = input.readProperty('useColliders');
        const mask = input.readProperty('collisionMask');
        const restitution = input.readProperty('restitution');
        if (typeof mask === 'number' || typeof restitution === 'number'
            || ((enable !== undefined || plane !== undefined || colliders !== undefined)
                && input.readProperty('_enable') === undefined && input.readProperty('mode') === undefined
                && input.readProperty('radiusScale') === undefined && input.readProperty('collidesWith') === undefined)) {
            this._restoreLegacyDefaults();
        }
        if (typeof enable === 'boolean') this._enable = enable;
        if (typeof plane === 'boolean') this._usePlane = plane;
        if (typeof colliders === 'boolean') this._useColliders = colliders;
        if (typeof mask === 'number') this.collidesWith = mask;
        if (typeof restitution === 'number') this.bounce.constant = restitution;
        input.readThis();
        this._targetConfigured = true;
    }

    private readonly _scale = new Vec3(1, 1, 1);
    private readonly _normal = new Vec3();
    private readonly _widthAxis = new Vec3();
    private readonly _depthAxis = new Vec3();
    private _world?: ParticleCollisionWorld;

    /** @engineInternal Prepare once per simulation step, using the same scale as the renderer. */
    public prepare (scale?: Readonly<Vec3>, previewWorld?: ParticleCollisionWorld): void {
        this._scale.set(scale ?? Vec3.ONE);
        if (this.useColliders) {
            const world = previewWorld ?? (this._world ??= new ParticleCollisionWorld());
            world.prepare();
        }
        if (!this.usePlane) return;
        Vec3.normalize(this._normal, this.planeNormal);
        if (this.planeSize.x > 0 || this.planeSize.y > 0) {
            const reference = Math.abs(this._normal.z) > 0.999999 ? Vec3.UNIT_Y : Vec3.UNIT_Z;
            Vec3.cross(this._widthAxis, this._normal, reference);
            this._widthAxis.normalize();
            Vec3.cross(this._depthAxis, this._widthAxis, this._normal);
        }
    }

    /** Sweep the frame displacement, including offsets applied by animation modules. */
    public move (
        p: Particle,
        dt: number,
        world: Mat4 | null,
        inverse: Mat4,
        physics?: ParticlePhysics,
        frameStart?: Vec3,
        onImpact?: (particle: Particle, worldPosition: Vec3, worldCenter: Vec3) => void,
        previewWorld?: ParticleCollisionWorld,
    ): void {
        if (dt <= 0) return;
        if (!this.usePlane && (!physics || !this.useColliders)) {
            Vec3.scaleAndAdd(p.position, p.position, p.ultimateVelocity, dt);
            return;
        }
        const start = frameStart ?? p.position;
        physicalVelocity.set(p.ultimateVelocity);
        Vec3.subtract(velocity, p.position, start);
        Vec3.scaleAndAdd(velocity, physicalVelocity, velocity, 1 / dt);
        ray.o.set(start);
        if (world) {
            Vec3.transformMat4(ray.o, ray.o, world);
            Vec3.transformMat4Normal(velocity, velocity, world);
            Vec3.transformMat4Normal(physicalVelocity, physicalVelocity, world);
        }
        const mesh = p.particleSystem?.renderer?.renderMode === ParticleRenderMode.Mesh
            && (!this.useColliders || this.mode === ParticleCollisionMode.Mode3D);
        const size = Math.max(
            Math.abs(p.size.x * this._scale.x),
            Math.abs(p.size.y * this._scale.y),
            mesh ? Math.abs(p.size.z * this._scale.z) : 0,
        );
        const radius = 0.5 * size * Math.max(0, this.radiusScale);
        const collisionWorld = previewWorld ?? this._world;
        let remaining = dt;
        for (let impact = 0; impact < maxImpacts && remaining > 0; ++impact) {
            const speed = velocity.length();
            if (!speed) break;
            Vec3.multiplyScalar(ray.d, velocity, 1 / speed);
            const travel = speed * remaining;
            const planeDistance = this.usePlane ? this._sweepPlane(travel, radius) : Infinity;
            const hit = physics && this.useColliders && collisionWorld?.sweep(this, physics, ray, Math.min(travel, planeDistance), radius)
                ? collisionWorld : undefined;
            if (!hit && planeDistance === Infinity) {
                if (!impact) {
                    Vec3.scaleAndAdd(p.position, p.position, p.ultimateVelocity, dt);
                    return;
                }
                Vec3.scaleAndAdd(ray.o, ray.o, velocity, remaining);
                break;
            }

            const distance = hit ? hit.distance : planeDistance;
            const normal = hit ? hit.normal : this._normal;
            Vec3.scaleAndAdd(ray.o, ray.o, ray.d, distance);
            const correction = hit ? hit.correction : Math.max(0, this.planeDistance + radius - Vec3.dot(normal, ray.o));
            Vec3.scaleAndAdd(ray.o, ray.o, normal, correction);
            if (hit) {
                contact.set(hit.point);
                if (!previewWorld && this.colliderForce) hit.applyForce(this, velocity, size);
            } else {
                Vec3.scaleAndAdd(contact, ray.o, normal, -radius);
            }
            onImpact?.(p, contact, ray.o);
            // Keep the center just outside the surface to avoid a second hit at distance zero.
            Vec3.scaleAndAdd(ray.o, ray.o, normal, 1e-5);
            remaining = Math.max(0, remaining - distance / speed);
            const age = p.startLifetime > 0 ? clamp01(1 - p.remainingLifetime / p.startLifetime) : 0;
            const rand = pseudoRandom((p.randomSeed ^ ParticleModuleRandSeed.COLLISION) >>> 0);
            const bounce = clamp01(this.bounce.evaluate(age, rand));
            const retention = 1 - clamp01(this.dampen.evaluate(age, rand));
            reflect(velocity, normal, bounce, retention);
            // Noise contributes displacement only. Persist the impulse on the physical velocity.
            reflect(physicalVelocity, normal, bounce, retention);
            const loss = clamp01(this.lifetimeLoss.evaluate(age, rand));
            if (loss > 0) p.remainingLifetime -= p.startLifetime * loss;
            const outgoingSpeed = physicalVelocity.length();
            if ((loss > 0 && p.remainingLifetime <= 0) || outgoingSpeed < this.minKillSpeed || outgoingSpeed > this.maxKillSpeed) {
                p.remainingLifetime = -1;
                break;
            }
        }
        if (world) {
            Vec3.transformMat4(p.position, ray.o, inverse);
            Vec3.transformMat4Normal(physicalVelocity, physicalVelocity, inverse);
        } else {
            p.position.set(ray.o);
        }
        p.setEffectiveVelocity(physicalVelocity);
    }

    private _sweepPlane (travel: number, radius: number): number {
        const approach = Vec3.dot(this._normal, ray.d);
        if (approach >= 0) return Infinity;
        const height = Vec3.dot(this._normal, ray.o) - this.planeDistance;
        const distance = Math.max(0, (radius - height) / approach);
        if (distance > travel) return Infinity;
        const { x: width, y: depth } = this.planeSize;
        if (width <= 0 && depth <= 0) return distance;
        // A particle that already fell past an edge must not snap back up through the surface.
        if (height < -1e-6) return Infinity;
        Vec3.scaleAndAdd(contact, ray.o, ray.d, distance);
        if (width > 0 && Math.abs(Vec3.dot(contact, this._widthAxis)) > width * 0.5 + 1e-6) return Infinity;
        if (depth > 0 && Math.abs(Vec3.dot(contact, this._depthAxis)) > depth * 0.5 + 1e-6) return Infinity;
        return distance;
    }
}
