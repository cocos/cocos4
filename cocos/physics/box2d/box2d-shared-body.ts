import { IVec3Like, Vec3 } from '../../core';
import { Node } from '../../scene-graph';
import { TransformBit } from '../../scene-graph/node-enum';
import { ERigidBodyType, PhysicsGroup, PhysicsSystem } from '../framework';
import { B2BodyType, BodyId } from './box2d-types';
import { readYaw, writeYaw } from './box2d-coord';
import type { Box2DRigidBody } from './box2d-rigid-body';
import type { Box2DShape } from './box2d-shape';
import type { Box2DWorld } from './box2d-world';

const _pos = new Vec3();
const _scale = new Vec3();

// Avoid passing infinity to the solver for full damping.
export const FULL_DAMPING_COEFFICIENT = 1e30;

function bodyType (v: ERigidBodyType): B2BodyType {
    return v === ERigidBodyType.DYNAMIC ? B2BodyType.Dynamic
        : v === ERigidBodyType.KINEMATIC ? B2BodyType.Kinematic : B2BodyType.Static;
}

// Match the per-second velocity retention of 1 - d using Box2D damping over one substep.
function dampingCoefficient (d: number, h: number): number {
    if (!(d > 0)) return 0;
    if (d >= 1) return FULL_DAMPING_COEFFICIENT;
    return Math.expm1(-h * Math.log1p(-d)) / h;
}

export class Box2DSharedBody {
    private static readonly _map = new WeakMap<Node, Box2DSharedBody>();

    static getSharedBody (node: Node, world: Box2DWorld, wrappedBody?: Box2DRigidBody): Box2DSharedBody {
        let sb = this._map.get(node);
        if (!sb || sb.world !== world) {
            sb = new Box2DSharedBody(node, world);
            this._map.set(node, sb);
        }
        if (wrappedBody) {
            sb.wrappedBody = wrappedBody;
            sb.setGroup(wrappedBody.rigidBody.group);
            // A collider can create the body before RigidBody.onEnable.
            sb.setDamping(wrappedBody.rigidBody.linearDamping, false);
            sb.setDamping(wrappedBody.rigidBody.angularDamping, true);
        }
        return sb;
    }

    wrappedBody: Box2DRigidBody | null = null;
    bodyId: BodyId | null = null;
    group: number = PhysicsGroup.DEFAULT;
    mask = PhysicsSystem.instance.collisionMatrix[PhysicsGroup.DEFAULT];
    private _explicitMask = false;
    readonly shapes: Box2DShape[] = [];
    private _ref = 0;
    private _enabled = false;
    private _bodyType = B2BodyType.Static;
    worldIndex = -1;
    private _needYaw = false;
    private _nodeY = 0;
    private _localWrite = true;
    private _angularLocked = false;
    private _lockX = false;
    private _lockZ = false;
    private _fixed = -1;
    private _mass = 0;
    private _linearDamping = 0;
    private _angularDamping = 0;
    private readonly _lastScale = new Vec3(1, 1, 1);

    // Last pose shared by the node and solver, independent of node dirty flags.
    private _poseX = 0;
    private _poseZ = 0;
    private _cos = 1;
    private _sin = 0;
    private _velocityPending = false;
    private _vx = 0;
    private _vz = 0;
    private _driveLimitSq = 0.25;

    private _kinematic: { x: number; z: number; angle: number; moved: boolean; stop: boolean } | null = null;
    // Allocated once, only on bodies actually driven by node translations.
    private _drive: { dx: number; dz: number; queued: boolean; applied: boolean } | null = null;

    set reference (v: boolean) {
        this._ref += v ? 1 : -1;
        if (this._ref === 0) this.destroy();
    }

    set bodyEnabled (v: boolean) {
        this._enabled = v;
        if (!v && this._drive) this.cancelDrive();
        // An enabled collider keeps the shared body in the world independently of RigidBody.
        if (this.bodyId) {
            if (!this.shapes.length) this.world.impl?.bodyEnable(this.bodyId, v);
        } else if (v) {
            this.world.whenReady(() => {
                if (this._enabled && !this.bodyId) this.ensureBody();
            });
        }
    }

    private constructor (readonly node: Node, readonly world: Box2DWorld) {}

    detachRigidBody (body: Box2DRigidBody): void {
        if (this.wrappedBody !== body) return;
        this.wrappedBody = null;
        this._enabled = this._velocityPending = false;
        this._mass = 0;
        if (this._ref > 1) {
            this.setDamping(0, false);
            this.setDamping(0, true);
            if (!this.bodyId || !this.world.impl) return;
            this.setType(ERigidBodyType.STATIC);
        }
    }

    private ensureBody (): void {
        const api = this.world.impl!;
        this.node.getWorldPosition(_pos);
        const angle = readYaw(this.node);
        this._nodeY = _pos.y;
        this._localWrite = this.world.isLocalWrite(this.node);
        const com = this.wrappedBody?.rigidBody;
        const type = com ? bodyType(com.type) : B2BodyType.Static;
        this._bodyType = type;
        this.node.getWorldScale(this._lastScale);
        this.rememberPose(_pos.x, _pos.z, angle);
        if (type === B2BodyType.Kinematic) this.trackKinematic(true);
        this._fixed = this.fixedRotationWanted() ? 1 : 0;
        const h = this.world.dampingStep;
        const linearDamping = this._kinematic ? 0 : dampingCoefficient(this._linearDamping, h);
        this.bodyId = api.createBody(this.world.worldId!, type, _pos.x, _pos.z, this._cos, this._sin, {
            linearDamping,
            angularDamping: this._kinematic || this._angularDamping === this._linearDamping
                ? linearDamping : dampingCoefficient(this._angularDamping, h),
            gravityScale: com?.useGravity ? 1 : 0,
            fixedRotation: this._fixed === 1,
            lockX: !this._kinematic && this._lockX,
            lockY: !this._kinematic && this._lockZ,
            bullet: this.wrappedBody?.isUsingCCD() ?? false,
            allowSleep: com ? com.allowSleep : true,
        });
        if (!this._kinematic && (this._linearDamping || this._angularDamping)) this.world.trackDamping(this, true);
        this.refreshMass();
        if (this._velocityPending) this.setLinearVelocity(this._vx, this._vz);
        this.world.addSharedBody(this);
    }

    setMass (v: number): void {
        if (!(v > 0) || this._mass === v) return;
        this._mass = v;
        this.refreshMass();
    }

    setDamping (value: number, angular: boolean): void {
        const d = value > 0 ? Math.min(1, value) : 0;
        if (d === (angular ? this._angularDamping : this._linearDamping)) return;
        const damped = !!(this._linearDamping || this._angularDamping);
        if (angular) this._angularDamping = d;
        else this._linearDamping = d;
        const api = this.world.impl;
        if (!this.bodyId || !api || this._kinematic) return;
        const enabled = !!(this._linearDamping || this._angularDamping);
        if (damped !== enabled) this.world.trackDamping(this, enabled);
        const coefficient = dampingCoefficient(d, this.world.dampingStep);
        if (angular) api.bodySetAngularDamping(this.bodyId, coefficient);
        else api.bodySetLinearDamping(this.bodyId, coefficient);
    }

    refreshDamping (): void {
        const api = this.world.impl;
        if (!this.bodyId || !api) return;
        const h = this.world.dampingStep;
        if (this._linearDamping) api.bodySetLinearDamping(this.bodyId, dampingCoefficient(this._linearDamping, h));
        if (this._angularDamping) api.bodySetAngularDamping(this.bodyId, dampingCoefficient(this._angularDamping, h));
    }

    // Box2D recomputes mass from density after shape, type and motion lock changes.
    refreshMass (): void {
        if (this.bodyId && this._bodyType === B2BodyType.Dynamic && this._mass > 0) {
            const shape = this.shapes.length === 1 ? this.shapes[0] : null;
            const inertia = shape?.impl && !this.fixedRotationWanted() ? shape.yawInertia(this._mass) : undefined;
            this.world.impl?.bodySetMass(this.bodyId, this._mass, inertia);
        }
    }

    private fixedRotationWanted (): boolean {
        return !this._kinematic && this._angularLocked;
    }

    private refreshLocks (): void {
        const fixed = this.fixedRotationWanted();
        this._fixed = fixed ? 1 : 0;
        if (this.bodyId && this.world.impl) {
            this.world.impl.bodySetMotionLocks(
                this.bodyId,
                !this._kinematic && this._lockX,
                !this._kinematic && this._lockZ,
                fixed,
            );
            this.refreshMass();
        }
    }

    refreshYaw (): void {
        const yaw = !this.fixedRotationWanted() || this.shapes.some((shape) => shape.usesYaw);
        if (yaw && !this._needYaw && this.bodyId && this.world.impl) {
            const angle = readYaw(this.node);
            if (this.yawChanged(angle)) {
                this.world.impl.bodySetTransform(this.bodyId, this._poseX, this._poseZ, angle);
                this.rememberPose(this._poseX, this._poseZ, angle);
            }
        }
        this._needYaw = yaw;
    }

    setYawEnabled (enable: boolean): void {
        this._angularLocked = !enable;
        if (this._fixed !== (this.fixedRotationWanted() ? 1 : 0)) this.refreshLocks();
        this.refreshYaw();
    }

    setLinearFactor (x: number, z: number): void {
        if (this._lockX === (x === 0) && this._lockZ === (z === 0)) return;
        this._lockX = x === 0;
        this._lockZ = z === 0;
        this.refreshLocks();
    }

    addShape (shape: Box2DShape): void {
        if (this.shapes.indexOf(shape) !== -1) return;
        this.shapes.push(shape);
        this.invalidateDriveLimit();
        this.refreshYaw();
        this.world.whenReady(() => {
            if (!this._ref || shape.impl || this.shapes.indexOf(shape) < 0) return;
            if (!this.bodyId) this.ensureBody();
            else if (!this._enabled && this.shapes.length === 1) this.world.impl!.bodyEnable(this.bodyId, true);
            shape.createOnBody();
        });
    }

    removeShape (shape: Box2DShape): void {
        const i = this.shapes.indexOf(shape);
        if (i < 0) return;
        this.shapes.splice(i, 1);
        this.invalidateDriveLimit();
        shape.destroyOnBody();
        if (!this._enabled && !this.shapes.length && this.bodyId) this.world.impl?.bodyEnable(this.bodyId, false);
        this.refreshYaw();
    }

    setType (v: ERigidBodyType): void {
        const t = bodyType(v);
        if (!this.bodyId || !this.world.impl || this._bodyType === t) return;
        if (this._drive) this.cancelDrive();
        this._bodyType = t;
        this.world.impl.bodySetType(this.bodyId, t);
        if (this._kinematic || t === B2BodyType.Kinematic) {
            this.trackKinematic(t === B2BodyType.Kinematic);
            this.refreshLocks();
            this.refreshYaw();
            if (this._kinematic) {
                this.world.trackDamping(this, false);
                this.world.impl.bodySetLinearDamping(this.bodyId, 0);
                this.world.impl.bodySetAngularDamping(this.bodyId, 0);
            } else if (this._linearDamping || this._angularDamping) {
                this.world.trackDamping(this, true);
                this.refreshDamping();
            }
        } else this.refreshMass();
    }

    private trackKinematic (enabled: boolean): void {
        if (enabled) {
            this._needYaw = true;
            this._kinematic = {
                x: this._poseX,
                z: this._poseZ,
                angle: Math.atan2(this._sin, this._cos),
                moved: false,
                stop: true,
            };
        } else this._kinematic = null;
        this.world.trackKinematic(this, enabled);
    }

    setGroup (value: number): void {
        if (this.group === value) return;
        this.group = value;
        if (!this._explicitMask) this.mask = this.matrixMask();
        this.refreshFilters();
    }

    setMask (value: number): void {
        this._explicitMask = true;
        if (this.mask === value) return;
        this.mask = value;
        this.refreshFilters();
    }

    private matrixMask (): number {
        const matrix = PhysicsSystem.instance.collisionMatrix;
        if (matrix[this.group] !== undefined) return matrix[this.group];
        let mask = 0;
        for (let g = this.group; g; g &= g - 1) mask |= matrix[g & -g];
        return mask;
    }

    refreshMatrix (): void {
        if (this._explicitMask) return;
        const mask = this.matrixMask();
        if (this.mask === mask) return;
        this.mask = mask;
        this.refreshFilters();
    }

    private refreshFilters (): void {
        for (const shape of this.shapes) shape.refreshFilter();
    }

    getPendingLinearVelocity (out: IVec3Like): void {
        out.x = this._velocityPending ? this._vx : 0;
        out.y = 0;
        out.z = this._velocityPending ? this._vz : 0;
    }

    setLinearVelocity (vx: number, vz: number): void {
        if (!this.bodyId || !this.world.impl) {
            this._velocityPending = true;
            this._vx = vx;
            this._vz = vz;
            return;
        }
        this._velocityPending = false;
        if (this._kinematic) this._kinematic.stop = true;
        this.world.impl.bodySetLinearVelocity(this.bodyId, vx, vz);
    }

    setAngularVelocity (w: number): void {
        if (this._kinematic) this._kinematic.stop = true;
        if (this.bodyId) this.world.impl?.bodySetAngularVelocity(this.bodyId, w);
    }

    private rememberPose (x: number, z: number, angle: number): void {
        this._poseX = x;
        this._poseZ = z;
        this._cos = Math.cos(angle);
        this._sin = Math.sin(angle);
    }

    private yawChanged (angle: number): boolean {
        return Math.abs(Math.cos(angle) - this._cos) > 1e-6 || Math.abs(Math.sin(angle) - this._sin) > 1e-6;
    }

    syncSceneToPhysics (teleport = false): void {
        const flags = this.node.hasChangedFlags;
        if ((!flags && !teleport) || !this.bodyId || !this.world.impl) return;
        const api = this.world.impl;
        const node = this.node;
        this._localWrite = this.world.isLocalWrite(node);
        if (flags & TransformBit.SCALE) {
            node.getWorldScale(_scale);
            const last = this._lastScale;
            if (_scale.x !== last.x || _scale.y !== last.y || _scale.z !== last.z) {
                last.set(_scale);
                for (const shape of this.shapes) shape.updateScale();
            }
        }

        const pos = this._localWrite ? node.position : node.worldPosition;
        const x = pos.x;
        const z = pos.z;
        this._nodeY = pos.y;
        const readRotation = this._needYaw && !!(flags & TransformBit.ROTATION);
        const angle = readRotation ? readYaw(node) : 0;
        const rotate = readRotation && this.yawChanged(angle);
        // Multiple synchronizations can precede one fixed step. Last target wins.
        if (this._drive && (this._drive.queued || teleport)) this.cancelDrive();
        // JSB can expose a double local position and a float world position.
        const moved = (x !== this._poseX || z !== this._poseZ)
            && (Math.fround(x) !== Math.fround(this._poseX) || Math.fround(z) !== Math.fround(this._poseZ));
        // While a step is being published the cached pose may still be from
        // the preceding step. A teleport back to that pose must reach Box2D.
        const override = teleport && this.world.overridePendingPose(this);
        if (!rotate && !moved && !override) return;
        if (!teleport && moved && this._bodyType === B2BodyType.Dynamic && this._enabled
            && (this.wrappedBody?.nodeDriveAsVelocity ?? this.world.nodeDriveAsVelocity)
            && this.queueDrive(x - this._poseX, z - this._poseZ)) {
            if (rotate) {
                api.bodySetTransform(this.bodyId, this._poseX, this._poseZ, angle);
                this.rememberPose(this._poseX, this._poseZ, angle);
            }
            return;
        }
        const yaw = readRotation ? angle : Math.atan2(this._sin, this._cos);
        api.bodySetTransform(this.bodyId, x, z, yaw);
        this.rememberPose(x, z, yaw);
        if (this._kinematic) this._kinematic.moved = true;
        if (this._bodyType === B2BodyType.Dynamic && !api.bodyIsAwake(this.bodyId)) {
            api.bodySetAwake(this.bodyId, true);
        }
    }

    invalidateDriveLimit (): void {
        // A scale change can resize all shapes on a compound. Rescan just once on the next drive.
        this._driveLimitSq = -1;
    }

    private refreshDriveLimit (): void {
        let extent = 0;
        for (let i = 0; i < this.shapes.length; i++) extent = Math.max(extent, this.shapes[i].maxExtent);
        const limit = extent > 0 ? 2 * extent : 0.5;
        this._driveLimitSq = limit * limit;
    }

    private queueDrive (dx: number, dz: number): boolean {
        if (this._driveLimitSq < 0) this.refreshDriveLimit();
        if (dx * dx + dz * dz > this._driveLimitSq) return false;
        const d = this._drive || (this._drive = { dx: 0, dz: 0, queued: false, applied: false });
        if (!d.queued) {
            d.queued = true;
            this.world.enqueueDrive(this);
        }
        d.dx = dx;
        d.dz = dz;
        return true;
    }

    private cancelDrive (): void {
        const d = this._drive!;
        d.dx = d.dz = 0;
        d.applied = false;
    }

    beginDrive (dt: number, index: number, suspendedDamping: BodyId[]): number {
        const d = this._drive!;
        d.queued = false;
        const id = this.bodyId;
        if (!id || (!d.dx && !d.dz)) return index;
        // Full damping would erase a node target before the first solver substep.
        // Keep the drive in the solver so contacts and motion locks still apply.
        if (this._linearDamping === 1 && ((!this._lockX && d.dx !== 0) || (!this._lockZ && d.dz !== 0))) {
            suspendedDamping.push(id);
            this.world.impl!.bodySetLinearDamping(id, 0);
        }
        // Divide before writing f32 to retain the scalar path's rounding.
        this.world.impl!.writeDrive(index, id, d.dx / dt, d.dz / dt);
        d.applied = true;
        d.dx = d.dz = 0;
        return index + 1;
    }

    finishDrive (): void {
        // A blocked or locked body may have no move event. Undo the node's requested position.
        if (this._drive!.applied && this.bodyId) this.syncPhysicsPose(this._poseX, this._poseZ, this._cos, this._sin);
    }

    // Queries see the target immediately. Start the step at the previous pose to avoid integrating twice.
    beginKinematic (dt: number): void {
        const k = this._kinematic!;
        const id = this.bodyId!;
        const api = this.world.impl!;
        if (!k.moved) {
            if (k.stop) {
                api.bodySetLinearVelocity(id, 0, 0);
                api.bodySetAngularVelocity(id, 0);
                k.stop = false;
            }
            return;
        }
        const angle = Math.atan2(this._sin, this._cos);
        let delta = angle - k.angle;
        if (delta > Math.PI) delta -= 2 * Math.PI;
        else if (delta < -Math.PI) delta += 2 * Math.PI;
        api.bodySetTransform(id, k.x, k.z, k.angle);
        api.bodySetLinearVelocity(id, (this._poseX - k.x) / dt, (this._poseZ - k.z) / dt);
        api.bodySetAngularVelocity(id, delta / dt);
        k.x = this._poseX;
        k.z = this._poseZ;
        k.angle = angle;
        k.stop = true;
    }

    finishKinematic (): void {
        const k = this._kinematic!;
        if (!k.moved) return;
        // Keep the exact target even when Box2D clamps the speed or approximates the rotation.
        this.world.impl!.bodySetTransform(this.bodyId!, k.x, k.z, k.angle);
        k.moved = false;
    }

    syncPhysicsPose (x: number, z: number, c: number, s: number): void {
        if (this._bodyType !== B2BodyType.Dynamic) return;
        const posChanged = x !== this._poseX || z !== this._poseZ || !!this._drive?.applied;
        if (this._drive) this._drive.applied = false;
        const yawChanged = this._needYaw && (c !== this._cos || s !== this._sin);
        this._poseX = x;
        this._poseZ = z;
        this._cos = c;
        this._sin = s;
        if (!posChanged && !yawChanged) return;
        if (posChanged) {
            if (this._localWrite) this.node.setPosition(x, this._nodeY, z);
            else this.node.setWorldPosition(x, this._nodeY, z);
        }
        if (yawChanged) writeYaw(this.node, c, s, this._localWrite);
    }

    private destroy (): void {
        if (Box2DSharedBody._map.get(this.node) === this) Box2DSharedBody._map.delete(this.node);
        this.world.removeSharedBody(this);
        if (this.bodyId && this.world.impl) this.world.impl.destroyBody(this.bodyId);
        this.bodyId = null;
    }
}
