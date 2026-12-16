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

import { CCFloat, Eventify, _decorator, serializable } from '../../../../core';
import { Component } from '../../../../scene-graph';
import type { IJoint2D } from '../../../spec/i-physics-joint';
import { PhysicsSystem2D } from '../../physics-system';

const { ccclass, type } = _decorator;

// Keep event handling and serialized break thresholds out of builds without Box2D v3.
@ccclass('cc.Joint2DBase')
export abstract class Joint2DBase extends Eventify(Component) {
    abstract get impl (): IJoint2D | null;

    /**
     * @en BREAK is emitted on the joint and on PhysicsSystem2D with the disabled joint as its argument.
     * Re-enable the component to create a new native joint.
     * @zh BREAK 会在关节和 PhysicsSystem2D 上分别派发，参数为已禁用的关节组件。
     * 重新启用组件可以创建新关节。
     */
    static readonly EventType = { BREAK: 'joint-break' } as const;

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
        this.impl?.setBreakThresholds?.();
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
        this.impl?.setBreakThresholds?.();
    }

    @serializable
    private _breakForce = 0;
    @serializable
    private _breakTorque = 0;

    protected override onLoad (): void {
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
        if (value > 0 && this.impl && !PhysicsSystem2D.instance.supportsJointBreakEvents) {
            throw new Error('Breaking a Joint2D requires the Box2D v3 backend.');
        }
    }
}
