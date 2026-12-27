import { getError, geometry, IVec3Like, Vec3 } from '../../core';
import {
    BoxCollider, CapsuleCollider, Collider, ConeCollider, CylinderCollider,
    PhysicsMaterial, PhysicsSystem, RigidBody, SphereCollider, EAxisDirection,
} from '../framework';
import { IBaseShape, IBoxShape, ICapsuleShape, IConeShape, ICylinderShape, ISphereShape } from '../spec/i-physics-shape';
import { ShapeCreateOpts, ShapeId } from './box2d-types';
import { readYaw } from './box2d-coord';
import { Box2DSharedBody } from './box2d-shared-body';
import { Box2DWorld } from './box2d-world';

const _bounds = new Vec3();
// Match Bullet cone bounds and inertia without inflating the collision footprint.
const CONE_MARGIN = 0.04;

export abstract class Box2DShape<T extends Collider = Collider> implements IBaseShape {
    impl: ShapeId | null = null;
    collider!: T;
    sharedBody!: Box2DSharedBody;
    protected _isTrigger = false;
    private readonly _center = new Vec3();
    protected readonly _circle: boolean = true;
    // Cache the last submitted shape properties to avoid redundant broad-phase updates.
    private _offsetX = 0;
    private _offsetZ = 0;
    protected _halfX = 0;
    private _halfZ = 0;
    private _friction = 0;
    private _restitution = 0;
    private _contactEvents = false;
    private _category = 0;
    private _mask = 0;

    get usesYaw (): boolean {
        return !this._circle || this._center.x !== 0 || this._center.z !== 0;
    }

    get maxExtent (): number {
        return Math.max(this._halfX, this._halfZ);
    }

    get attachedRigidBody (): RigidBody | null {
        return this.sharedBody.wrappedBody ? this.sharedBody.wrappedBody.rigidBody : null;
    }

    initialize (v: T): void {
        this.collider = v;
        this.sharedBody = (PhysicsSystem.instance.physicsWorld as Box2DWorld).getSharedBody(v.node);
        this.sharedBody.reference = true;
    }

    onLoad (): void {
        this.setCenter(this.collider.center);
        this.setAsTrigger(this.collider.isTrigger);
    }

    onEnable (): void { this.sharedBody.addShape(this); }
    onDisable (): void { this.sharedBody.removeShape(this); }
    onDestroy (): void { this.sharedBody.reference = false; }

    createOnBody (): void {
        // Restore mass once, after the new shape is attached.
        this.destroyOnBody(false);
        const api = this.sharedBody.world.impl;
        const body = this.sharedBody.bodyId;
        if (!api || !body) return;
        const opts = this.shapeOpts();
        this.readGeometry();
        this.impl = api.createShape(body, this._circle, this._halfX, this._halfZ, this._offsetX, this._offsetZ, opts);
        this._friction = opts.friction;
        this._restitution = opts.restitution;
        this._category = opts.categoryBits;
        this._mask = opts.maskBits;
        this._contactEvents = opts.enableContactEvents;
        this.sharedBody.world.registerShape(this, this.impl);
        if (opts.isSensor || opts.enableContactEvents) this.sharedBody.world.enableEvents();
        this.sharedBody.refreshMass();
        this.sharedBody.wrappedBody?.flushPendingAngularVelocity();
    }

    destroyOnBody (updateMass = true): void {
        if (!this.impl) return;
        const id = this.impl;
        const body = this.sharedBody;
        body.world.unregisterShape(id);
        this.impl = null;
        if (!body.world.impl || !body.bodyId) return;
        body.world.impl.destroyShape(id, updateMass);
        if (updateMass) body.refreshMass();
    }

    setMaterial (v: PhysicsMaterial | null): void {
        // Preserve existing contacts when the material changes.
        this.refreshSurface(v);
    }
    setAsTrigger (v: boolean): void {
        // Changing the sensor flag requires replacing the shape.
        if (this._isTrigger === v) return;
        this._isTrigger = v;
        if (this.impl) this.createOnBody();
    }
    setCenter (v: IVec3Like): void {
        if (this._center.x === v.x && this._center.y === v.y && this._center.z === v.z) return;
        const usedYaw = this.usesYaw;
        this._center.set(v.x, v.y, v.z);
        if (usedYaw !== this.usesYaw && this.sharedBody.shapes.includes(this)) this.sharedBody.refreshYaw();
        this.geometryChanged();
    }
    updateScale (): void { this.geometryChanged(); }

    // Use the Y-axis inertia for single shapes and the aggregate mass data for compounds.
    yawInertia (_mass: number): number | undefined { return undefined; }

    protected abstract halfExtents (out: Vec3, scale: IVec3Like): void;

    protected localBounds (out: Vec3): void {
        this.halfExtents(out, this.collider.node.worldScale);
    }

    protected get rotatesBounds (): boolean { return true; }

    private boundsCenter (out: Vec3): void {
        // Match the center used by BulletShape.getAABB and getBoundingSphere.
        const p = this.collider.node.worldPosition;
        out.set(p.x + this._center.x, p.y + this._center.y, p.z + this._center.z);
    }

    getAABB (v: geometry.AABB): void {
        this.boundsCenter(v.center);
        const h = v.halfExtents;
        this.localBounds(h);
        if (!this.rotatesBounds) return;
        const angle = readYaw(this.collider.node);
        const c = Math.abs(Math.cos(angle));
        const s = Math.abs(Math.sin(angle));
        const hx = h.x;
        h.x = c * hx + s * h.z;
        h.z = s * hx + c * h.z;
    }

    getBoundingSphere (v: geometry.Sphere): void {
        this.boundsCenter(v.center);
        this.localBounds(_bounds);
        v.radius = Math.hypot(_bounds.x, _bounds.y, _bounds.z);
    }

    updateEventListener (): void {
        if (!this.impl) return;
        const enabled = this.needsContacts();
        if (enabled === this._contactEvents) return;
        const api = this.sharedBody.world.impl;
        if (!api) return;
        if (enabled && api.shapeHasContacts(this.impl)) {
            // Box2D snapshots the contact event flag when a pair starts touching.
            this.createOnBody();
            return;
        }
        api.shapeEnableContactEvents(this.impl, enabled);
        this._contactEvents = enabled;
        if (enabled) this.sharedBody.world.enableEvents();
    }

    setGroup (v: number): void { this.sharedBody.setGroup(v); }
    getGroup (): number { return this.sharedBody.group; }
    addGroup (v: number): void { this.setGroup(this.sharedBody.group | v); }
    removeGroup (v: number): void { this.setGroup(this.sharedBody.group & ~v); }
    setMask (v: number): void { this.sharedBody.setMask(v); }
    getMask (): number { return this.sharedBody.mask; }
    addMask (v: number): void { this.setMask(this.sharedBody.mask | v); }
    removeMask (v: number): void { this.setMask(this.sharedBody.mask & ~v); }

    refreshSurface (v = this.collider.sharedMaterial): void {
        const api = this.sharedBody.world.impl;
        if (!this.impl) return;
        const { friction, restitution } = v || PhysicsSystem.instance.defaultMaterial;
        if (friction === this._friction && restitution === this._restitution) return;
        if (!api) return;
        api.shapeSetSurface(this.impl, friction, restitution);
        this._friction = friction;
        this._restitution = restitution;
    }

    refreshFilter (): void {
        const api = this.sharedBody.world.impl;
        if (!this.impl) return;
        const { group, mask } = this.sharedBody;
        if (group === this._category && mask === this._mask) return;
        if (!api) return;
        api.shapeSetFilter(this.impl, group, mask);
        this._category = group;
        this._mask = mask;
    }

    // Preserve the sign of mirrored offsets, but keep all dimensions positive.
    private readGeometry (): boolean {
        const scale = this.collider.node.worldScale;
        const ox = this._center.x * scale.x;
        const oz = this._center.z * scale.z;
        this.halfExtents(_bounds, scale);
        const hx = _bounds.x;
        const hz = _bounds.z;
        const resized = hx !== this._halfX || hz !== this._halfZ;
        if (!resized && ox === this._offsetX && oz === this._offsetZ) return false;
        if (resized) this.sharedBody.invalidateDriveLimit();
        this._offsetX = ox;
        this._offsetZ = oz;
        this._halfX = hx;
        this._halfZ = hz;
        return true;
    }

    protected geometryChanged (): void {
        if (!this.impl) return;
        const api = this.sharedBody.world.impl;
        if (!api || !this.readGeometry()) return;
        api.shapeSetGeometry(this.impl, this._circle, this._halfX, this._halfZ, this._offsetX, this._offsetZ);
        this.sharedBody.refreshMass();
    }

    private needsContacts (): boolean {
        return !this._isTrigger && this.collider.needCollisionEvent;
    }

    private shapeOpts (): ShapeCreateOpts {
        const mat = this.collider.sharedMaterial || PhysicsSystem.instance.defaultMaterial;
        return {
            friction: mat.friction,
            restitution: mat.restitution,
            isSensor: this._isTrigger,
            categoryBits: this.sharedBody.group,
            maskBits: this.sharedBody.mask,
            enableContactEvents: this.needsContacts(),
        };
    }
}

export class Box2DBoxShape extends Box2DShape<BoxCollider> implements IBoxShape {
    protected readonly _circle = false;

    updateSize (): void { this.geometryChanged(); }

    protected halfExtents (out: Vec3, scale: IVec3Like): void {
        const size = this.collider.size;
        const min = PhysicsSystem.instance.minVolumeSize;
        out.set(
            Math.max(min, size.x * Math.abs(scale.x) * 0.5),
            Math.max(min, size.y * Math.abs(scale.y) * 0.5),
            Math.max(min, size.z * Math.abs(scale.z) * 0.5),
        );
    }
}

export class Box2DSphereShape extends Box2DShape<SphereCollider> implements ISphereShape {
    protected get rotatesBounds (): boolean { return false; }

    updateRadius (): void { this.geometryChanged(); }

    yawInertia (mass: number): number | undefined {
        return this._isTrigger ? undefined : 0.4 * mass * this._halfX ** 2;
    }

    protected halfExtents (out: Vec3, scale: IVec3Like): void {
        const max = Math.max(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z));
        const radius = Math.max(PhysicsSystem.instance.minVolumeSize, this.collider.radius * max);
        out.set(radius, radius, radius);
    }
}

abstract class Box2DAxialShape<T extends CylinderCollider | CapsuleCollider | ConeCollider> extends Box2DShape<T> {
    protected abstract readonly _name: string;

    initialize (collider: T): void {
        this.setDirection(collider.direction);
        super.initialize(collider);
    }

    setDirection (direction: number): void {
        if (direction !== EAxisDirection.Y_AXIS) throw new Error(getError(9647, this._name));
    }

    setRadius (_value: number): void { this.geometryChanged(); }

    protected radius (scale: IVec3Like): number {
        return Math.max(0.001, this.collider.radius * Math.max(Math.abs(scale.x), Math.abs(scale.z)));
    }
}

export class Box2DCylinderShape extends Box2DAxialShape<CylinderCollider> implements ICylinderShape {
    protected readonly _name = 'CylinderCollider';

    setHeight (_value: number): void { /* Height does not affect the XZ footprint. */ }

    protected halfExtents (out: Vec3, scale: IVec3Like): void {
        const r = this.radius(scale);
        out.set(r, this.collider.height * Math.abs(scale.y) * 0.5, r);
    }
}

export class Box2DCapsuleShape extends Box2DAxialShape<CapsuleCollider> implements ICapsuleShape {
    protected readonly _name = 'CapsuleCollider';

    setCylinderHeight (_value: number): void { /* Height does not affect the XZ footprint. */ }

    yawInertia (mass: number): number | undefined {
        return this._isTrigger ? undefined : 2 / 3 * mass * this._halfX ** 2;
    }

    protected halfExtents (out: Vec3, scale: IVec3Like): void {
        const r = this.radius(scale);
        out.set(r, r + this.collider.cylinderHeight * Math.abs(scale.y) * 0.5, r);
    }
}

export class Box2DConeShape extends Box2DAxialShape<ConeCollider> implements IConeShape {
    protected readonly _name = 'ConeCollider';
    protected get rotatesBounds (): boolean { return false; }

    setHeight (_value: number): void { /* Height does not affect the XZ footprint. */ }

    yawInertia (mass: number): number | undefined {
        return this._isTrigger ? undefined : 2 / 3 * mass * (this._halfX + 3 * CONE_MARGIN) ** 2;
    }

    protected halfExtents (out: Vec3, scale: IVec3Like): void {
        const r = this.radius(scale);
        out.set(r, this.collider.height * Math.abs(scale.y) * 0.5, r);
    }

    protected localBounds (out: Vec3): void {
        super.localBounds(out);
        const margin = 2 * CONE_MARGIN;
        out.set(out.x + margin, out.y + margin, out.z + margin);
    }
}
