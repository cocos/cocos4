import { IVec3Like, Vec3 } from '../../core';
import { ERigidBodyType, PhysicsSystem, RigidBody } from '../framework';
import { IRigidBody } from '../spec/i-rigid-body';
import { Box2DSharedBody } from './box2d-shared-body';
import type { BodyId } from './box2d-types';
import { Box2DWorld } from './box2d-world';

const _worldVector = new Vec3();
const _worldPoint = new Vec3();

export class Box2DRigidBody implements IRigidBody {
    get impl (): BodyId | null { return this.sharedBody?.bodyId ?? null; }
    rigidBody!: RigidBody;
    sharedBody!: Box2DSharedBody;
    // Undefined inherits the world's policy.
    nodeDriveAsVelocity?: boolean;

    teleport (position: IVec3Like): void {
        this.sharedBody.node.setWorldPosition(position.x, position.y, position.z);
        this.sharedBody.syncSceneToPhysics(true);
    }
    private _enabled = false;
    private _ccd = false;
    private _sleepThreshold = 0.1;
    private _pendingAngularVelocity: number | null = null;
    private _factorX = 1;
    private _factorZ = 1;
    private _factorYaw = 1;

    get isAwake (): boolean {
        const id = this.sharedBody.bodyId;
        const api = this.sharedBody.world.impl;
        if (!id || !api) return false;
        return api.bodyIsAwake(id);
    }
    get isSleepy (): boolean { return false; }
    get isSleeping (): boolean { return !this.isAwake; }

    initialize (v: RigidBody): void {
        this.rigidBody = v;
        this._sleepThreshold = PhysicsSystem.instance.sleepThreshold ?? 0.1;
        this.sharedBody = (PhysicsSystem.instance.physicsWorld as Box2DWorld).getSharedBody(v.node, this);
        this.sharedBody.reference = true;
    }

    onEnable (): void {
        this._enabled = true;
        this.setType(this.rigidBody.type);
        this.setMass(this.rigidBody.mass);
        this.setAllowSleep(this.rigidBody.allowSleep);
        this.setLinearDamping(this.rigidBody.linearDamping);
        this.setAngularDamping(this.rigidBody.angularDamping);
        this.setLinearFactor(this.rigidBody.linearFactor);
        this.setAngularFactor(this.rigidBody.angularFactor);
        this.useGravity(this.rigidBody.useGravity);

        this.sharedBody.bodyEnabled = true;
        this.sharedBody.world.whenReady(() => {
            if (!this._enabled || !this.sharedBody.bodyId) return;
            this.setSleepThreshold(this._sleepThreshold);
            this.flushPendingAngularVelocity();
        });
    }

    onDisable (): void {
        this._enabled = false;
        this.sharedBody.bodyEnabled = false;
    }

    onDestroy (): void {
        this._enabled = false;
        this.sharedBody.detachRigidBody(this);
        this.sharedBody.reference = false;
    }

    setType (v: ERigidBodyType): void { this.sharedBody.setType(v); }
    setMass (v: number): void { this.sharedBody.setMass(v); }
    setLinearDamping (v: number): void { this.sharedBody.setDamping(v, false); }
    setAngularDamping (v: number): void { this.sharedBody.setDamping(v, true); }
    useGravity (v: boolean): void {
        const id = this.sharedBody.bodyId;
        if (id && this.sharedBody.world.impl) this.sharedBody.world.impl.bodySetGravityScale(id, v ? 1 : 0);
    }
    setLinearFactor (v: IVec3Like): void {
        // A zero factor also locks the corresponding solver axis.
        this._factorX = v.x;
        this._factorZ = v.z;
        this.sharedBody.setLinearFactor(v.x, v.z);
    }
    setAngularFactor (v: IVec3Like): void {
        this._factorYaw = v.y;
        this.sharedBody.setYawEnabled(v.y !== 0);
    }
    setAllowSleep (v: boolean): void {
        const id = this.sharedBody.bodyId;
        const api = this.sharedBody.world.impl;
        if (!id || !api) return;
        api.bodyEnableSleeping(id, v);
    }
    wakeUp (): void {
        const id = this.sharedBody.bodyId;
        if (id && this.sharedBody.world.impl) this.sharedBody.world.impl.bodySetAwake(id, true);
    }
    sleep (): void {
        if (!this.rigidBody.allowSleep) return;
        const id = this.sharedBody.bodyId;
        if (id && this.sharedBody.world.impl) this.sharedBody.world.impl.bodySetAwake(id, false);
    }
    clearState (): void { this.clearVelocity(); this.clearForces(); }
    clearForces (): void {
        const id = this.sharedBody.bodyId;
        if (id) this.sharedBody.world.impl?.bodyClearForces(id);
    }
    clearVelocity (): void {
        this.setLinearVelocity(Vec3.ZERO);
        this.setAngularVelocity(Vec3.ZERO);
    }
    setSleepThreshold (v: number): void {
        if (v < 0 || !Number.isFinite(v)) return;
        this._sleepThreshold = v;
        const id = this.sharedBody.bodyId;
        const api = this.sharedBody.world.impl;
        if (id && api) api.bodySetSleepThreshold(id, v);
    }
    getSleepThreshold (): number { return this._sleepThreshold; }
    useCCD (v: boolean): void {
        this._ccd = v;
        const id = this.sharedBody.bodyId;
        const api = this.sharedBody.world.impl;
        if (id && api) api.bodySetBullet(id, v);
    }
    isUsingCCD (): boolean { return this._ccd; }

    getLinearVelocity (out: IVec3Like): void {
        const id = this.sharedBody.bodyId;
        const api = this.sharedBody.world.impl;
        if (!id || !api) {
            this.sharedBody.getPendingLinearVelocity(out);
            return;
        }
        api.bodyGetLinearVelocity(id, out);
    }

    setLinearVelocity (value: IVec3Like): void {
        this.sharedBody.setLinearVelocity(value.x, value.z);
    }

    getAngularVelocity (out: IVec3Like): void {
        const id = this.sharedBody.bodyId;
        const api = this.sharedBody.world.impl;
        out.x = 0; out.z = 0;
        out.y = (id && api) ? -api.bodyGetAngularVelocity(id) : -(this._pendingAngularVelocity ?? 0);
    }

    setAngularVelocity (value: IVec3Like): void {
        const id = this.sharedBody.bodyId;
        if (!id || !this.sharedBody.world.impl) {
            this._pendingAngularVelocity = -value.y;
            return;
        }
        this._pendingAngularVelocity = null;
        this.sharedBody.setAngularVelocity(-value.y);
    }

    // Add all shapes before setting angular velocity. Changing the center of mass affects linear velocity.
    flushPendingAngularVelocity (): void {
        if (this._pendingAngularVelocity === null || !this._enabled) return;
        const body = this.sharedBody;
        if (!body.bodyId || !body.world.impl || body.shapes.some((shape) => !shape.impl)) return;
        body.setAngularVelocity(this._pendingAngularVelocity);
        this._pendingAngularVelocity = null;
    }

    applyForce (force: IVec3Like, relativePoint?: IVec3Like): void {
        const id = this.sharedBody.bodyId;
        const api = this.sharedBody.world.impl;
        if (!id || !api) return;
        const fx = force.x * this._factorX;
        const fy = force.z * this._factorZ;
        // Cocos measures the lever arm from the center of mass.
        const factor = relativePoint ? this._factorYaw : 0;
        api.bodyApplyForce(id, fx, fy, (relativePoint?.x ?? 0) * factor, (relativePoint?.z ?? 0) * factor);
    }
    applyLocalForce (force: IVec3Like, relativePoint?: IVec3Like): void {
        const q = this.sharedBody.node.worldRotation;
        this.applyForce(
            Vec3.transformQuat(_worldVector, force, q),
            relativePoint && Vec3.transformQuat(_worldPoint, relativePoint, q),
        );
    }
    applyImpulse (force: IVec3Like, relativePoint?: IVec3Like): void {
        const id = this.sharedBody.bodyId;
        if (!id || !this.sharedBody.world.impl) return;
        const api = this.sharedBody.world.impl;
        const fx = force.x * this._factorX;
        const fy = force.z * this._factorZ;
        const angular = relativePoint ? (relativePoint.x * fy - relativePoint.z * fx) * this._factorYaw : 0;
        api.bodyApplyImpulse(id, fx, fy, angular);
    }
    applyLocalImpulse (force: IVec3Like, relativePoint?: IVec3Like): void {
        const q = this.sharedBody.node.worldRotation;
        this.applyImpulse(
            Vec3.transformQuat(_worldVector, force, q),
            relativePoint && Vec3.transformQuat(_worldPoint, relativePoint, q),
        );
    }
    applyTorque (torque: IVec3Like): void {
        const id = this.sharedBody.bodyId;
        if (!id || !this.sharedBody.world.impl) return;
        this.sharedBody.world.impl.bodyApplyTorque(id, -torque.y * this._factorYaw);
    }
    applyLocalTorque (torque: IVec3Like): void {
        this.applyTorque(Vec3.transformQuat(_worldVector, torque, this.sharedBody.node.worldRotation));
    }

    setGroup (v: number): void { this.sharedBody.setGroup(v); }
    getGroup (): number { return this.sharedBody.group; }
    addGroup (v: number): void { this.setGroup(this.sharedBody.group | v); }
    removeGroup (v: number): void { this.setGroup(this.sharedBody.group & ~v); }
    setMask (v: number): void { this.sharedBody.setMask(v); }
    getMask (): number { return this.sharedBody.mask; }
    addMask (v: number): void { this.setMask(this.sharedBody.mask | v); }
    removeMask (v: number): void { this.setMask(this.sharedBody.mask & ~v); }
}
