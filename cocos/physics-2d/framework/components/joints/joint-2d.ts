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

import { EDITOR_NOT_IN_PREVIEW } from 'internal:constants';
import { Vec2, _decorator, tooltip, serializable, CCFloat, Eventify } from '../../../../core';
import { RigidBody2D } from '../rigid-body-2d';
import { IJoint2D } from '../../../spec/i-physics-joint';
import { EJoint2DType } from '../../physics-types';
import { createJoint } from '../../physics-selector';
import { PhysicsSystem2D } from '../../physics-system';
import { Component } from '../../../../scene-graph';

const { ccclass, type } = _decorator;

@ccclass('cc.Joint2D')
export class Joint2D extends Eventify(Component) {
    /**
     * @en BREAK is emitted on the joint and on PhysicsSystem2D with the disabled joint as its argument.
     * Re-enable the component to create a new native joint.
     * @zh BREAK 会在关节和 PhysicsSystem2D 上分别派发，参数为已禁用的关节组件。
     * 重新启用组件可以创建新关节。
     */
    static readonly EventType = { BREAK: 'joint-break' } as const;

    /**
     * @en
     * The position of Joint2D in the attached rigid body's local space.
     * @zh
     * 在自身刚体的本地空间中，Joint2D的位置。
     */
    @serializable
    @tooltip('i18n:physics2d.joint.anchor')
    anchor = new Vec2();

    /**
     * @en
     * The position of Joint2D in the connected rigid body's local space.
     * @zh
     * 在连接刚体的本地空间中，Joint2D的位置。
     */
    @serializable
    @tooltip('i18n:physics2d.joint.connectedAnchor')
    connectedAnchor = new Vec2();

    /**
     * @en Whether two rigid bodies connected by this joint can collide. In Box2D v3, sensors use
     * a separate overlap query and report filtered overlaps regardless of this flag.
     * @zh 关节连接的两个刚体是否可以碰撞。Box2D v3 的传感器使用独立的重叠查询，
     * 会报告通过碰撞分组过滤的重叠事件，此开关对这些事件无效。
     */
    @serializable
    @tooltip('i18n:physics2d.joint.collideConnected')
    collideConnected = false;

    /**
     * @en
     * The jointed rigid body, null means link to a static rigid body at the world origin.
     * @zh
     * 关节连接的刚体，为空时表示连接到位于世界原点的静态刚体。
     */
    @type(RigidBody2D)
    @serializable
    @tooltip('i18n:physics2d.joint.connectedBody')
    connectedBody: RigidBody2D | null = null;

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
        this._joint?.setBreakThresholds?.();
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
        this._joint?.setBreakThresholds?.();
    }

    /**
     * @en
     * the Joint2D attached rigid-body.
     * @zh
     * 关节所绑定的刚体组件。
     */
    _body: RigidBody2D | null = null;
    get body (): RigidBody2D | null {
        return this._body;
    }

    get impl (): IJoint2D | null {
        return this._joint;
    }

    protected _joint: IJoint2D | null = null;

    @serializable
    private _breakForce = 0;
    @serializable
    private _breakTorque = 0;

    /**
     * @en
     * the type of this joint.
     * @zh
     * 此关节的类型。
     */
    TYPE = EJoint2DType.None;

    protected override onLoad (): void {
        if (!EDITOR_NOT_IN_PREVIEW) {
            this._validateBreakThreshold(this._breakForce, 'breakForce');
            this._validateBreakThreshold(this._breakTorque, 'breakTorque');
            if ((this._breakForce || this._breakTorque) && !PhysicsSystem2D.instance.supportsJointBreakEvents) {
                throw new Error('Breaking a Joint2D requires the Box2D v3 backend.');
            }
            this._joint = createJoint(this.TYPE);
            this._joint.initialize(this);

            this._body = this.getComponent(RigidBody2D);
        }
    }

    protected override onEnable (): void {
        if (this._joint && this._joint.onEnable) {
            this._joint.onEnable();
        }
    }

    protected override onDisable (): void {
        if (this._joint && this._joint.onDisable) {
            this._joint.onDisable();
        }
    }

    protected override start (): void {
        if (this._joint && this._joint.start) {
            this._joint.start();
        }
    }

    protected override onDestroy (): void {
        if (this._joint && this._joint.onDestroy) {
            this._joint.onDestroy();
        }
    }

    /**
     * @en
     * If the physics engine is box2d, need to call this function to apply current changes to joint, this will regenerate inner box2d joint.
     * @zh
     * 如果物理引擎是 box2d, 需要调用此函数来应用当前 joint 中的修改。
     */
    apply (): void {
        if (this._joint && this._joint.apply) {
            this._joint.apply();
        }
    }

    private _validateBreakThreshold (value: number, property: string): void {
        const solverValue = Math.fround(value);
        if (!Number.isFinite(value) || value < 0 || !Number.isFinite(solverValue) || (value > 0 && solverValue === 0)) {
            throw new RangeError(`Joint2D.${property} must be a non-negative number representable as a single-precision float.`);
        }
        if (value > 0 && this._joint && !PhysicsSystem2D.instance.supportsJointBreakEvents) {
            throw new Error('Breaking a Joint2D requires the Box2D v3 backend.');
        }
    }
}
