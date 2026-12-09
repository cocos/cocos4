/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

import { IVec2Like, Quat, Vec2, Vec3, toDegree, toRadian } from '../../core';
import { Node } from '../../scene-graph';
import { PhysicsSystem2D, RigidBody2D, ERigidBody2DType, PHYSICS_2D_PTM_RATIO } from '../framework';
import type { IRigidBody2D } from '../spec/i-rigid-body';
import { BodyProperty } from './api';
import type { Box2D3World } from './physics-world';
import type { Box2D3Shape } from './shapes';

const rotationEuler = new Vec3();
const worldPosition = new Vec3();
const PTM = PHYSICS_2D_PTM_RATIO;

export function nodeAngle (node: Node): number {
    Quat.toEulerInYXZOrder(rotationEuler, node.worldRotation);
    return toRadian(rotationEuler.z);
}

export class Box2D3RigidBody implements IRigidBody2D {
    private _id = 0;
    private _component!: RigidBody2D;
    private _world!: Box2D3World;
    private _enabled = false;
    private _hasEnabled = false;
    private readonly _shapes = new Set<Box2D3Shape>();
    private readonly _joints = new Set<{ detach(): void }>();
    private readonly _position = new Vec2();
    private readonly _animatedPosition = new Vec2();
    private _animatedAngle = 0;

    get impl (): number {
        return this._id;
    }

    get rigidBody (): RigidBody2D {
        return this._component;
    }

    get isAwake (): boolean {
        return this._get(BodyProperty.Awake) !== 0;
    }

    get isSleeping (): boolean {
        return !this.isAwake;
    }

    initialize (component: RigidBody2D): void {
        this._component = component;
        this._world = PhysicsSystem2D.instance.physicsWorld as Box2D3World;
        PhysicsSystem2D.instance._callAfterStep(this, this._create);
    }

    private _create (): void {
        const component = this._component;
        if (this._id || !this._world.impl || !component.isValid) return;

        const position = component.node.worldPosition;
        const angle = nodeAngle(component.node);
        this._animatedPosition.set(position.x / PTM, position.y / PTM);
        this._animatedAngle = angle;
        const type = component.type === ERigidBody2DType.Animated ? ERigidBody2DType.Kinematic : component.type;
        this._id = this._world.api.b2v3_bodyCreate(this._world.impl, type, this._animatedPosition.x, this._animatedPosition.y, angle);
        if (!this._id) {
            throw new Error('Box2D v3 failed to allocate a rigid body.');
        }
        this._world.bodies.add(this);
        this.setLinearDamping(component.linearDamping);
        this.setAngularDamping(component.angularDamping);
        this.setGravityScale(component.gravityScale);
        this.setAllowSleep(component.allowSleep);
        this.setFixedRotation(component.fixedRotation);
        if (component.lockPositionX || component.lockPositionY) {
            this.setTranslationLocks(component.lockPositionX, component.lockPositionY);
        }
        this._set(BodyProperty.Bullet, Number(component.bullet));
        // The public velocity accessors already delegate to this body at this point.
        const initialVelocity = component as unknown as { _linearVelocity: Vec2; _angularVelocity: number };
        this.setLinearVelocity(initialVelocity._linearVelocity);
        this.setAngularVelocity(initialVelocity._angularVelocity);
        this._updateEnabled();
    }

    onEnable (): void {
        this.setActive(true);
    }

    onDisable (): void {
        this.setActive(false);
    }

    onDestroy (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this.detach);
    }

    detach (): void {
        if (!this._id) return;
        for (const joint of this._joints) {
            joint.detach();
        }
        for (const shape of this._shapes) {
            shape.detach();
        }
        this._world.api.b2v3_bodyDestroy(this._id);
        this._world.bodies.delete(this);
        this._id = 0;
    }

    addShape (shape: Box2D3Shape): void {
        this._shapes.add(shape);
    }

    removeShape (shape: Box2D3Shape): void {
        this._shapes.delete(shape);
    }

    addJoint (joint: { detach (): void }): void {
        this._joints.add(joint);
    }

    removeJoint (joint: { detach (): void }): void {
        this._joints.delete(joint);
    }

    syncSceneToPhysics (): void {
        const node = this._component.node;
        const dirty = node.hasChangedFlags;
        if (!dirty) return;
        if (dirty & Node.TransformBit.SCALE) {
            for (const shape of Array.from(this._shapes)) {
                if (shape.collider.node === node) shape.apply();
            }
        }
        if (!(dirty & (Node.TransformBit.POSITION | Node.TransformBit.ROTATION))) return;

        const position = node.worldPosition;
        const angle = nodeAngle(node);
        if (this._component.type === ERigidBody2DType.Animated) {
            this._animatedPosition.set(position.x / PTM, position.y / PTM);
            this._animatedAngle = angle;
        } else {
            this._readTransform();
            const previous = this._world.floats;
            const x = position.x / PTM;
            const y = position.y / PTM;
            const angularDifference = Math.atan2(Math.sin(angle - previous[2]), Math.cos(angle - previous[2]));
            // Avoid waking a body because a float pose was converted through scene coordinates.
            if (Math.fround(x) !== previous[0] || Math.fround(y) !== previous[1] || Math.abs(angularDifference) > 1e-6) {
                this._world.api.b2v3_bodySetTransform(this._id, x, y, angle);
            }
        }
    }

    syncPhysicsToScene (): void {
        if (!this.isActive()) return;
        if (this._component.type === ERigidBody2DType.Animated) {
            this._world.api.b2v3_bodySetVelocity(this._id, 0, 0);
            this.setAngularVelocity(0);
            return;
        }
        this._readTransform();
        const values = this._world.floats;
        const node = this._component.node;
        const angle = toDegree(values[2]);
        worldPosition.set(values[0] * PTM, values[1] * PTM, node.worldPosition.z);
        node.setWorldPosition(worldPosition);
        node.setWorldRotationFromEuler(0, 0, angle);
    }

    animate (dt: number): void {
        if (this._component.type !== ERigidBody2DType.Animated || !this.isActive()) return;
        this._readTransform();
        const values = this._world.floats;
        const x = (this._animatedPosition.x - values[0]) / dt;
        const y = (this._animatedPosition.y - values[1]) / dt;
        const deltaAngle = this._animatedAngle - values[2];
        this._world.api.b2v3_bodySetVelocity(this._id, x, y);
        this.setAngularVelocity(Math.atan2(Math.sin(deltaAngle), Math.cos(deltaAngle)) / dt);
    }

    setType (value: ERigidBody2DType): void {
        if (!this._id) return;
        if (this._component.type === ERigidBody2DType.Animated) {
            this._readTransform();
            const values = this._world.floats;
            this._animatedPosition.set(values[0], values[1]);
            this._animatedAngle = values[2];
        }
        this._set(BodyProperty.Type, value === ERigidBody2DType.Animated ? ERigidBody2DType.Kinematic : value);
    }

    setLinearDamping (value: number): void { this._set(BodyProperty.LinearDamping, value); }
    setAngularDamping (value: number): void { this._set(BodyProperty.AngularDamping, value); }
    setGravityScale (value: number): void { this._set(BodyProperty.GravityScale, value); }
    setFixedRotation (value: boolean): void { this._set(BodyProperty.FixedRotation, Number(value)); }
    setTranslationLocks (lockX: boolean, lockY: boolean): void {
        if (this._id) {
            this._world.api.b2v3_bodySetTranslationLocks(this._id, Number(lockX), Number(lockY));
        }
    }
    setAllowSleep (value: boolean): void { this._set(BodyProperty.AllowSleep, Number(value)); }
    setSleepThreshold (speed: number): void { this._set(BodyProperty.SleepThreshold, speed); }
    getSleepThreshold (): number { return this._get(BodyProperty.SleepThreshold); }
    setAngularVelocity (value: number): void { this._set(BodyProperty.AngularVelocity, value); }

    getAngularVelocity (): number { return this._get(BodyProperty.AngularVelocity); }
    getMass (): number { return this._get(BodyProperty.Mass); }
    getInertia (): number {
        if (!this._id) return 0;
        this._world.api.b2v3_bodyReadCenter(this._id, 1, this._world.scratch);
        const values = this._world.floats;
        const centerDistanceSquared = values[0] * values[0] + values[1] * values[1];
        // The public Cocos API reports inertia about the body origin, while v3 reports it about the center of mass.
        return this._get(BodyProperty.Inertia) + this.getMass() * centerDistanceSquared;
    }
    isActive (): boolean { return this._get(BodyProperty.Enabled) !== 0; }
    wakeUp (): void { this._set(BodyProperty.Awake, 1); }
    sleep (): void { this._set(BodyProperty.Awake, 0); }

    setActive (value: boolean): void {
        this._enabled = value;
        PhysicsSystem2D.instance._callAfterStep(this, this._updateEnabled);
    }

    private _updateEnabled (): void {
        if (!this._id) return;
        this._set(BodyProperty.Enabled, Number(this._enabled));
        if (this._enabled && !this._hasEnabled) {
            // Box2D wakes a body on enable. Apply the authored awake state after that first enable.
            this._hasEnabled = true;
            this._set(BodyProperty.Awake, Number(this._component.awakeOnLoad));
        }
    }

    getLinearVelocity<Out extends IVec2Like> (out: Out): Out {
        if (!this._id) return assign(out, 0, 0);
        this._world.api.b2v3_bodyReadVelocity(this._id, this._world.scratch);
        const values = this._world.floats;
        return assign(out, values[0], values[1]);
    }

    setLinearVelocity (value: IVec2Like): void {
        if (this._id) this._world.api.b2v3_bodySetVelocity(this._id, value.x, value.y);
    }

    getLinearVelocityFromWorldPoint<Out extends IVec2Like> (point: IVec2Like, out: Out): Out {
        this.getWorldCenter(this._position);
        const dx = (point.x - this._position.x) / PTM;
        const dy = (point.y - this._position.y) / PTM;
        const angularVelocity = this.getAngularVelocity();
        this.getLinearVelocity(this._position);
        return assign(out, (this._position.x - angularVelocity * dy) * PTM, (this._position.y + angularVelocity * dx) * PTM);
    }

    getLocalVector<Out extends IVec2Like> (vector: IVec2Like, out: Out): Out {
        this._readTransform();
        return rotate(out, vector.x, vector.y, -this._world.floats[2]);
    }

    getWorldVector<Out extends IVec2Like> (vector: IVec2Like, out: Out): Out {
        this._readTransform();
        return rotate(out, vector.x, vector.y, this._world.floats[2]);
    }

    getLocalPoint<Out extends IVec2Like> (point: IVec2Like, out: Out): Out {
        this._readTransform();
        const values = this._world.floats;
        return rotate(out, point.x - values[0] * PTM, point.y - values[1] * PTM, -values[2]);
    }

    getWorldPoint<Out extends IVec2Like> (point: IVec2Like, out: Out): Out {
        this._readTransform();
        const values = this._world.floats;
        rotate(out, point.x, point.y, values[2]);
        out.x += values[0] * PTM;
        out.y += values[1] * PTM;
        return out;
    }

    getLocalCenter<Out extends IVec2Like> (out: Out): Out { return this._center(out, 1); }
    getWorldCenter<Out extends IVec2Like> (out: Out): Out { return this._center(out, 0); }

    private _center<Out extends IVec2Like> (out: Out, local: number): Out {
        if (!this._id) return assign(out, 0, 0);
        this._world.api.b2v3_bodyReadCenter(this._id, local, this._world.scratch);
        const values = this._world.floats;
        return assign(out, values[0] * PTM, values[1] * PTM);
    }

    applyForce (force: Vec2, point: Vec2, wake: boolean): void {
        this._applyVector(0, force, point.x / PTM, point.y / PTM, wake);
    }
    applyForceToCenter (force: Vec2, wake: boolean): void { this._applyVector(1, force, 0, 0, wake); }
    applyLinearImpulse (impulse: Vec2, point: Vec2, wake: boolean): void {
        this._applyVector(2, impulse, point.x / PTM, point.y / PTM, wake);
    }
    applyLinearImpulseToCenter (impulse: Vec2, wake: boolean): void { this._applyVector(3, impulse, 0, 0, wake); }
    applyTorque (torque: number, wake: boolean): void { this._applyTorque(0, torque, wake); }
    applyAngularImpulse (impulse: number, wake: boolean): void { this._applyTorque(1, impulse, wake); }

    private _applyVector (op: number, vector: IVec2Like, px: number, py: number, wake: boolean): void {
        if (this._id) this._world.api.b2v3_bodyVector(this._id, op, vector.x, vector.y, px, py, Number(wake));
    }

    private _applyTorque (op: number, value: number, wake: boolean): void {
        if (this._id) this._world.api.b2v3_bodyTorque(this._id, op, value, Number(wake));
    }

    private _readTransform (): void {
        if (this._id) {
            this._world.api.b2v3_bodyReadTransform(this._id, this._world.scratch);
        } else {
            this._world.floats.fill(0, 0, 3);
        }
    }

    private _set (key: BodyProperty, value: number): void {
        if (this._id) this._world.api.b2v3_bodySetFloat(this._id, key, value);
    }

    private _get (key: BodyProperty): number {
        return this._id ? this._world.api.b2v3_bodyGetFloat(this._id, key) : 0;
    }
}

function assign<Out extends IVec2Like> (out: Out, x: number, y: number): Out {
    out.x = x;
    out.y = y;
    return out;
}

function rotate<Out extends IVec2Like> (out: Out, x: number, y: number, angle: number): Out {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    return assign(out, x * cos - y * sin, x * sin + y * cos);
}
