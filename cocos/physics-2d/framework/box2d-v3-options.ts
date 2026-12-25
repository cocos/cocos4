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

import { CCBoolean, CCFloat, EventTarget, Eventify, _decorator, serializable } from '../../core';
import { Component } from '../../scene-graph';
import type { IBox2D3Body, IBox2D3Shape, IBox2D3Joint } from '../spec/i-box2d-v3';
import type { Collider2D } from './components/colliders/collider-2d';
import type { RigidBody2D } from './components/rigid-body-2d';
import type { Joint2D } from './components/joints/joint-2d';
import { EPhysicsMaterialCombine2D } from './box2d-v3-material';
import { PhysicsSystem2D } from './physics-system';

const { ccclass, type, property } = _decorator;

@ccclass('cc.Box2D3ColliderOptions')
export class Box2D3ColliderOptions {
    /** @engineInternal */
    _owner?: Collider2D;

    @serializable
    private _enableHitEvents = false;

    /**
     * @en Report `Physics2DEventType.HIT` for impacts on this collider. This is independent of
     * the rigid body's contact listener flag. Supported by Box2D v3.
     * @zh 为此碰撞体启用 `Physics2DEventType.HIT` 撞击事件。此设置独立于刚体的接触监听选项。
     * Box2D v3 支持此选项。
     */
    @type(CCBoolean)
    get enableHitEvents (): boolean {
        return this._enableHitEvents;
    }

    set enableHitEvents (value: boolean) {
        if (value === this._enableHitEvents) return;
        if (value && this._owner?.impl) this._validateHitEvents();
        this._enableHitEvents = value;
        (this._owner?.impl as IBox2D3Shape | null)?.onHitEventsChanged?.();
    }

    /**
     * @en Dimensionless resistance to rolling on this surface. Zero disables it.
     * Call apply() after changing it at runtime. Requires Box2D v3.
     * @zh 此表面的无量纲滚动阻力。零表示关闭。运行时修改后调用 apply()，要求使用 Box2D v3。
     */
    @serializable
    @type(CCFloat)
    rollingResistance = 0;

    /**
     * @en Conveyor speed in meters per second along the Box2D contact tangent. A positive
     * value pushes to the right on an upward-facing floor. The solver adds the two surfaces'
     * speeds. Call apply() after changing it at runtime. Requires Box2D v3.
     * @zh 沿 Box2D 接触切线的传送带速度，单位为米每秒。朝上的平地使用正值时向右推动物体。
     * 求解器将接触的两个表面速度相加。
     * 运行时修改后调用 apply()，要求使用 Box2D v3。
     */
    @serializable
    @type(CCFloat)
    tangentSpeed = 0;

    /**
     * @en Friction combine mode. Call apply() after changing it at runtime. Requires Box2D v3.
     * @zh 摩擦合并方式。运行时修改后调用 apply()，要求使用 Box2D v3。
     */
    @serializable
    @type(EPhysicsMaterialCombine2D)
    frictionCombine = EPhysicsMaterialCombine2D.Default;

    /**
     * @en Restitution combine mode. Call apply() after changing it at runtime. Requires Box2D v3.
     * @zh 反弹合并方式。运行时修改后调用 apply()，要求使用 Box2D v3。
     */
    @serializable
    @type(EPhysicsMaterialCombine2D)
    restitutionCombine = EPhysicsMaterialCombine2D.Default;

    private _validateHitEvents (): void {
        if (!PhysicsSystem2D.instance.supportsHitEvents) {
            throw new Error('Collider2D.enableHitEvents requires the Box2D v3 backend.');
        }
    }

    /** @engineInternal */
    validate (): void {
        if (this._enableHitEvents) this._validateHitEvents();
        const { rollingResistance, tangentSpeed, frictionCombine, restitutionCombine } = this;
        if (rollingResistance === 0 && tangentSpeed === 0
            && frictionCombine === EPhysicsMaterialCombine2D.Default && restitutionCombine === EPhysicsMaterialCombine2D.Default) {
            return;
        }
        if (!PhysicsSystem2D.instance.supportsSurfaceMaterial) {
            throw new Error('Advanced Collider2D surface material settings require the Box2D v3 backend.');
        }
        if (!Number.isFinite(rollingResistance) || rollingResistance < 0 || !Number.isFinite(Math.fround(rollingResistance))) {
            throw new RangeError('Collider2D.rollingResistance must be finite and non-negative.');
        }
        if (!Number.isFinite(tangentSpeed) || !Number.isFinite(Math.fround(tangentSpeed))) {
            throw new RangeError('Collider2D.tangentSpeed must be finite.');
        }
        if (![frictionCombine, restitutionCombine].every((mode) => Number.isInteger(mode)
            && mode >= EPhysicsMaterialCombine2D.Default && mode <= EPhysicsMaterialCombine2D.Maximum)) {
            throw new RangeError('Collider2D material combine modes must be EPhysicsMaterialCombine2D values.');
        }
    }
}

@ccclass('cc.Box2D3BodyOptions')
export class Box2D3BodyOptions {
    /** @engineInternal */
    _owner?: RigidBody2D;

    /**
     * @en Returns the Box2D v3 sleep speed threshold in meters per second.
     * @zh 获取 Box2D v3 的休眠速度阈值，单位为米每秒。
     * @throws If the rigid body has not been initialized with a backend that supports sleep thresholds.
     */
    getSleepThreshold (): number {
        const body = this._owner?.impl as IBox2D3Body | null;
        if (!body?.impl || !body.getSleepThreshold) {
            throw new Error('Sleep threshold requires an initialized Box2D v3 rigid body.');
        }
        return body.getSleepThreshold();
    }

    /**
     * @en Sets the Box2D v3 sleep speed threshold in meters per second.
     * @zh 设置 Box2D v3 的休眠速度阈值，单位为米每秒。
     * @throws If the rigid body has not been initialized with a backend that supports sleep thresholds, or the speed is invalid.
     */
    setSleepThreshold (speed: number): void {
        const body = this._owner?.impl as IBox2D3Body | null;
        if (!body?.impl || !body.setSleepThreshold) {
            throw new Error('Sleep threshold requires an initialized Box2D v3 rigid body.');
        }
        if (!Number.isFinite(speed) || speed < 0 || !Number.isFinite(Math.fround(speed))) {
            throw new RangeError('Sleep threshold must be a non-negative finite speed.');
        }
        body.setSleepThreshold(speed);
    }

    /**
     * @en Prevents simulated translation of the center of mass along the world X axis.
     * Supported by Box2D v3. Direct node transforms can still reposition the body.
     * @zh 禁止模拟时质心沿世界 X 轴平移。Box2D v3 支持此选项，仍可通过节点变换直接移动刚体。
     */
    @type(CCBoolean)
    get lockPositionX (): boolean {
        return this._lockPositionX;
    }
    set lockPositionX (value: boolean) {
        this._setTranslationLocks(value, this._lockPositionY);
    }

    /**
     * @en Prevents simulated translation of the center of mass along the world Y axis.
     * Supported by Box2D v3. Direct node transforms can still reposition the body.
     * @zh 禁止模拟时质心沿世界 Y 轴平移。Box2D v3 支持此选项，仍可通过节点变换直接移动刚体。
     */
    @type(CCBoolean)
    get lockPositionY (): boolean {
        return this._lockPositionY;
    }
    set lockPositionY (value: boolean) {
        this._setTranslationLocks(this._lockPositionX, value);
    }

    private _setTranslationLocks (lockX: boolean, lockY: boolean): void {
        const body = this._owner?.impl as IBox2D3Body | null;
        if (body && (lockX || lockY) && !body.setTranslationLocks) {
            throw new Error('RigidBody2D translation locks require the Box2D v3 backend.');
        }
        body?.setTranslationLocks?.(lockX, lockY);
        this._lockPositionX = lockX;
        this._lockPositionY = lockY;
    }

    @serializable
    private _lockPositionX = false;
    @serializable
    private _lockPositionY = false;
}

@ccclass('cc.Box2D3JointOptions')
export class Box2D3JointOptions extends EventTarget {
    /** @engineInternal */
    _owner?: Joint2D;

    /**
     * @en Break threshold in newtons. Set to zero to disable force-based breaking. Supported by Box2D v3.
     * @zh 关节断裂力阈值，单位为牛顿。设为 0 时关闭基于力的断裂检测。Box2D v3 支持此选项。
     */
    @type(CCFloat)
    get breakForce (): number {
        return this._breakForce;
    }

    set breakForce (value: number) {
        this._validateBreakThreshold(value, 'breakForce');
        this._breakForce = value;
        (this._owner?.impl as IBox2D3Joint | null)?.setBreakThresholds?.();
    }

    /**
     * @en Break threshold in newton metres. Set to zero to disable torque-based breaking. Supported by Box2D v3.
     * @zh 关节断裂扭矩阈值，单位为牛顿米。设为 0 时关闭基于扭矩的断裂检测。Box2D v3 支持此选项。
     */
    @type(CCFloat)
    get breakTorque (): number {
        return this._breakTorque;
    }

    set breakTorque (value: number) {
        this._validateBreakThreshold(value, 'breakTorque');
        this._breakTorque = value;
        (this._owner?.impl as IBox2D3Joint | null)?.setBreakThresholds?.();
    }

    @serializable
    private _breakForce = 0;
    @serializable
    private _breakTorque = 0;

    /** @engineInternal */
    validate (): void {
        this._validateBreakThreshold(this._breakForce, 'breakForce');
        this._validateBreakThreshold(this._breakTorque, 'breakTorque');
        if ((this._breakForce || this._breakTorque) && !PhysicsSystem2D.instance.supportsJointBreakEvents) {
            throw new Error('Breaking a Joint2D requires the Box2D v3 backend.');
        }
    }

    private _validateBreakThreshold (value: number, property: string): void {
        const solverValue = Math.fround(value);
        if (!Number.isFinite(value) || value < 0 || !Number.isFinite(solverValue) || (value > 0 && solverValue === 0)) {
            throw new RangeError(`Joint2D.${property} must be a non-negative number representable as a single-precision float.`);
        }
        if (value > 0 && this._owner?.impl && !PhysicsSystem2D.instance.supportsJointBreakEvents) {
            throw new Error('Breaking a Joint2D requires the Box2D v3 backend.');
        }
    }
}

// ccbuild replaces these bases with the original component bases in legacy builds.
// Group the serialized data so a user's existing property can never be interpreted as a v3 setting.
@ccclass('cc.Box2D3ColliderBase')
export abstract class Box2D3ColliderBase extends Eventify(Component) {
    /** @engineInternal */
    @property({ type: Box2D3ColliderOptions, visible: true, displayName: 'Box2D v3' })
    readonly _box2dV3 = new Box2D3ColliderOptions();
}

@ccclass('cc.Box2D3BodyBase')
export abstract class Box2D3BodyBase extends Component {
    /** @engineInternal */
    @property({ type: Box2D3BodyOptions, visible: true, displayName: 'Box2D v3' })
    readonly _box2dV3 = new Box2D3BodyOptions();
}

@ccclass('cc.Box2D3JointBase')
export abstract class Box2D3JointBase extends Component {
    /** @engineInternal */
    @property({ type: Box2D3JointOptions, visible: true, displayName: 'Box2D v3' })
    readonly _box2dV3 = new Box2D3JointOptions();
}

/**
 * @en Per-component settings available in Box2D v3 builds. Settings stay with the
 * component when it is serialized. Call collider.apply() after editing surface material.
 * @zh Box2D v3 构建专用的组件设置。配置随组件序列化，修改表面材质后调用碰撞体的 apply()。
 */
export const Box2D3 = {
    /** @en Surface material and hit reporting. @zh 表面材质与撞击事件。 */
    collider (collider: Collider2D): Box2D3ColliderOptions {
        const options = collider._box2dV3;
        options._owner = collider;
        return options;
    },

    /** @en Translation locks and sleep speed. @zh 平移锁定与休眠速度。 */
    body (body: RigidBody2D): Box2D3BodyOptions {
        const options = body._box2dV3;
        options._owner = body;
        return options;
    },

    /** @en Force and torque thresholds and joint break events. @zh 断裂力、扭矩阈值与断裂事件。 */
    joint (joint: Joint2D): Box2D3JointOptions {
        const options = joint._box2dV3;
        options._owner = joint;
        return options;
    },
};
