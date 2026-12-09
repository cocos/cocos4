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

import { isValid, toRadian } from '../../core';
import { PHYSICS_2D_PTM_RATIO, PhysicsSystem2D } from '../framework';
import type { DistanceJoint2D, FixedJoint2D, HingeJoint2D, Joint2D, SliderJoint2D, SpringJoint2D, WheelJoint2D } from '../framework';
import type { IDistanceJoint, IFixedJoint, IHingeJoint, IJoint2D, ISliderJoint, ISpringJoint, IWheelJoint } from '../spec/i-physics-joint';
import type { Box2D3World } from './physics-world';
import type { Box2D3RigidBody } from './rigid-body';

const PTM = PHYSICS_2D_PTM_RATIO;

const enum JointKind {
    Rope,
    Spring,
    Fixed,
    Hinge,
    Slider,
    Wheel,
}

export abstract class Box2D3Joint<T extends Joint2D = Joint2D> implements IJoint2D {
    protected _component!: T;
    protected abstract readonly _kind: JointKind;

    private _id = 0;
    private _world!: Box2D3World;
    private _bodyA: Box2D3RigidBody | null = null;
    private _bodyB: Box2D3RigidBody | null = null;

    get impl (): number { return this._id; }

    initialize (joint: Joint2D): void {
        this._component = joint as T;
        this._world = PhysicsSystem2D.instance.physicsWorld as Box2D3World;
    }

    onEnable (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this._create);
    }

    start (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this._create);
    }

    onDisable (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this.detach);
    }

    onDestroy (): void {
        this.onDisable();
    }

    apply (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this._rebuild);
    }

    setBreakThresholds (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this._applyBreakThresholds);
    }

    private _applyBreakThresholds (): void {
        if (this._id) {
            this._world.api.b2v3_jointSetBreakThresholds(this._id, this._component.breakForce, this._component.breakTorque);
        }
    }

    breakByThreshold (id: number): Joint2D | null {
        const joint = this._component;
        if (this._id !== id || !isValid(joint, true) || !isValid(joint.node, true) || !joint.enabledInHierarchy) return null;
        if (this._bodyB) {
            // Restore collision candidates between bodies that were already overlapping.
            this._world.api.b2v3_jointSetCollideConnected(this._id, 1);
        }
        this.detach();
        joint.enabled = false;
        return joint;
    }

    detach (): void {
        if (!this._id) {
            return;
        }
        this._world.removeJoint(this._id);
        this._world.api.b2v3_jointDestroy(this._id);
        this._id = 0;
        this._bodyA?.removeJoint(this);
        this._bodyB?.removeJoint(this);
        this._bodyA = null;
        this._bodyB = null;
    }

    protected get frameAngleA (): number { return 0; }
    protected get frameAngleB (): number { return 0; }

    protected abstract getParameters (): number[];

    private _rebuild (): void {
        const joint = this._component;
        if (this._id && joint.enabledInHierarchy && joint.collideConnected && joint.connectedBody
            && joint.body?.impl === this._bodyA && joint.connectedBody.impl === this._bodyB) {
            // Ask Box2D to recheck stationary overlaps before replacing the joint.
            this._world.api.b2v3_jointSetCollideConnected(this._id, 1);
        }
        this.detach();
        this._create();
    }

    private _create (): void {
        const joint = this._component;
        if (this._id || !joint.isValid || !joint.enabledInHierarchy) {
            return;
        }

        const bodyA = joint.body?.impl as Box2D3RigidBody | undefined;
        const bodyB = joint.connectedBody?.impl as Box2D3RigidBody | undefined;
        if (!bodyA?.impl || (joint.connectedBody && !bodyB?.impl)) {
            return;
        }

        const world = this._world;
        const api = world.api;
        const params = this.getParameters();
        const bodyBId = bodyB?.impl ?? world.groundBody;
        const pointer = api.b2v3_alloc(params.length * Float32Array.BYTES_PER_ELEMENT);
        try {
            new Float32Array(api.memory.buffer, pointer, params.length).set(params);
            this._id = api.b2v3_jointCreate(
                this._kind,
                bodyA.impl,
                bodyBId,
                joint.anchor.x / PTM,
                joint.anchor.y / PTM,
                joint.connectedAnchor.x / PTM,
                joint.connectedAnchor.y / PTM,
                this.frameAngleA,
                this.frameAngleB,
                Number(joint.collideConnected),
                pointer,
            );
        } finally {
            api.b2v3_free(pointer);
        }
        if (!this._id) {
            return;
        }
        this._bodyA = bodyA;
        this._bodyB = bodyB ?? null;
        world.addJoint(this._id, this);
        if (joint.breakForce || joint.breakTorque) this._applyBreakThresholds();
        bodyA.addJoint(this);
        bodyB?.addJoint(this);
    }
}

export class Box2D3DistanceJoint extends Box2D3Joint<DistanceJoint2D> implements IDistanceJoint {
    protected readonly _kind = JointKind.Rope;

    protected getParameters (): number[] { return [this._component.maxLength / PTM]; }
    setMaxLength (): void { this.apply(); }
}

export class Box2D3SpringJoint extends Box2D3Joint<SpringJoint2D> implements ISpringJoint {
    protected readonly _kind = JointKind.Spring;

    protected getParameters (): number[] {
        return [this._component.distance / PTM, this._component.frequency, this._component.dampingRatio];
    }
    setDistance (): void { this.apply(); }
    setFrequency (): void { this.apply(); }
    setDampingRatio (): void { this.apply(); }
}

export class Box2D3FixedJoint extends Box2D3Joint<FixedJoint2D> implements IFixedJoint {
    protected readonly _kind = JointKind.Fixed;

    protected getParameters (): number[] { return [this._component.frequency, this._component.dampingRatio]; }
    setFrequency (): void { this.apply(); }
    setDampingRatio (): void { this.apply(); }
}

export class Box2D3HingeJoint extends Box2D3Joint<HingeJoint2D> implements IHingeJoint {
    protected readonly _kind = JointKind.Hinge;

    protected getParameters (): number[] {
        const { enableLimit, lowerAngle, upperAngle, enableMotor, motorSpeed, maxMotorTorque } = this._component;
        return [Number(enableLimit), toRadian(lowerAngle), toRadian(upperAngle), Number(enableMotor), toRadian(motorSpeed), maxMotorTorque];
    }
    enableMotor (): void { this.apply(); }
    setMaxMotorTorque (): void { this.apply(); }
    setMotorSpeed (): void { this.apply(); }
    enableLimit (): void { this.apply(); }
    setLowerAngle (): void { this.apply(); }
    setUpperAngle (): void { this.apply(); }
}

export class Box2D3SliderJoint extends Box2D3Joint<SliderJoint2D> implements ISliderJoint {
    protected readonly _kind = JointKind.Slider;

    protected override get frameAngleA (): number { return toRadian(this._component.angle); }
    protected override get frameAngleB (): number { return this.frameAngleA; }

    protected getParameters (): number[] {
        const { enableLimit, lowerLimit, upperLimit, enableMotor, motorSpeed, maxMotorForce } = this._component;
        return [Number(enableLimit), lowerLimit / PTM, upperLimit / PTM, Number(enableMotor), motorSpeed, maxMotorForce];
    }
    enableLimit (): void { this.apply(); }
    setLowerLimit (): void { this.apply(); }
    setUpperLimit (): void { this.apply(); }
    enableMotor (): void { this.apply(); }
    setMaxMotorForce (): void { this.apply(); }
    setMotorSpeed (): void { this.apply(); }
}

export class Box2D3WheelJoint extends Box2D3Joint<WheelJoint2D> implements IWheelJoint {
    protected readonly _kind = JointKind.Wheel;

    protected override get frameAngleA (): number { return toRadian(this._component.angle); }

    protected getParameters (): number[] {
        const { frequency, dampingRatio, enableMotor, motorSpeed, maxMotorTorque } = this._component;
        return [frequency, dampingRatio, Number(enableMotor), toRadian(motorSpeed), maxMotorTorque];
    }
    enableMotor (): void { this.apply(); }
    setMaxMotorTorque (): void { this.apply(); }
    setMotorSpeed (): void { this.apply(); }
    setFrequency (): void { this.apply(); }
    setDampingRatio (): void { this.apply(); }
}

/** A v2 joint without a port must never silently disappear from the simulation. */
export class Box2D3UnsupportedJoint implements IJoint2D {
    readonly impl = null;

    initialize (joint: Joint2D): never {
        throw new Error(`${joint.constructor.name} is unavailable with Box2D v3. Use a legacy Box2D backend for this scene.`);
    }

    apply (): void {}
}
