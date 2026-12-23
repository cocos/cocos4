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

import { Vec2, Rect, _decorator, Eventify, tooltip, serializable, CCFloat, CCBoolean, isValid } from '../../../../core';
import { PhysicsGroup } from '../../../../physics/framework/physics-enum';

import { RigidBody2D } from '../rigid-body-2d';
import { HAS_BOX2D_V3 } from '../../box2d-v3-support';
import { createShape, createShapeKey, selector } from '../../physics-selector';
import { ECollider2DType, EPhysicsMaterialCombine2D } from '../../physics-types';
import { PhysicsSystem2D } from '../../physics-system';
import { IBaseShape } from '../../../spec/i-physics-shape';
import { Component } from '../../../../scene-graph';

const { ccclass, editable, type } = _decorator;

@ccclass('cc.Collider2D')
export class Collider2D extends Eventify(Component) {
    @editable
    @tooltip('i18n:physics2d.collider.editing')
    editing = false;
    /**
     * @en Tag. If a node has several collider components, you can judge which type of collider is collided according to the tag.
     * @zh 标签。当一个节点上有多个碰撞组件时，在发生碰撞后，可以使用此标签来判断是节点上的哪个碰撞组件被碰撞了。
     */
    @type(CCFloat)
    @serializable
    @tooltip('i18n:physics2d.collider.tag')
    tag = 0;

    /**
     * @en
     * Gets or sets the group of the rigid body.
     * @zh
     * 获取或设置分组。
     */
    @type(PhysicsGroup)
    @tooltip('i18n:physics2d.collider.group')
    public get group (): number {
        return this._group;
    }
    public set group (v: number) {
        this._group = v;
        if (this._shape && this._shape.onGroupChanged) {
            this._shape.onGroupChanged();
        }
    }

    /**
     * @en The density.
     * @zh 密度。
     */
    @type(CCFloat)
    @tooltip('i18n:physics2d.collider.density')
    get density (): number {
        return this._density;
    }
    set density (v) {
        this._density = v;
    }

    /**
     * @en Report `Contact2DType.HIT` for impacts on this collider. This is independent of
     * the rigid body's contact listener flag. Supported by Box2D v3.
     * @zh 为此碰撞体启用 `Contact2DType.HIT` 撞击事件。此设置独立于刚体的接触监听选项。
     * Box2D v3 支持此选项。
     */
    @type(CCBoolean)
    get enableHitEvents (): boolean {
        return this._enableHitEvents;
    }

    set enableHitEvents (value: boolean) {
        if (value === this._enableHitEvents) return;
        if (value && this._shape) this._validateHitEvents();
        this._enableHitEvents = value;
        if (HAS_BOX2D_V3) this._shape?.onHitEventsChanged?.();
    }

    /**
     * @en
     * A sensor collider collects contact information but never generates a collision response
     * @zh
     * 一个传感器类型的碰撞体会产生碰撞回调，但是不会发生物理碰撞效果。
     */
    @type(CCBoolean)
    @tooltip('i18n:physics2d.collider.sensor')
    get sensor (): boolean {
        return this._sensor;
    }
    set sensor (v) {
        this._sensor = v;
    }

    /**
     * @en
     * The friction coefficient, usually in the range [0,1].
     * @zh
     * 摩擦系数，取值一般在 [0, 1] 之间。
     */
    @type(CCFloat)
    @tooltip('i18n:physics2d.collider.friction')
    get friction (): number {
        return this._friction;
    }
    set friction (v) {
        this._friction = v;
    }

    /**
     * @en
     * The restitution (elasticity) usually in the range [0,1].
     * @zh
     * 弹性系数，取值一般在 [0, 1]之间。
     */
    @type(CCFloat)
    @tooltip('i18n:physics2d.collider.restitution')
    get restitution (): number {
        return this._restitution;
    }
    set restitution (v) {
        this._restitution = v;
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

    /**
     * @en Position offset
     * @zh 位置偏移量
     */
    @type(Vec2)
    @tooltip('i18n:physics2d.collider.offset')
    get offset (): Vec2 {
        return this._offset;
    }
    set offset (v) {
        this._offset = v;
    }

    /**
     * @en The explicitly attached rigid body, or the same-node rigid body found during initialization
     * or when clearing an explicit attachment.
     * @zh 显式绑定的刚体，或在初始化或解除显式绑定时找到的同节点刚体。
     */
    get body (): RigidBody2D | null {
        const target = this._attachedRigidBody;
        if (target) {
            return isValid(target, true) && isValid(target.node, true) && this.node.scene === target.node.scene ? target : null;
        }
        return this._body;
    }

    /**
     * @en Explicit Box2D rigid body in the same scene. A null value uses the rigid body on this node, if present.
     * The collider's authored world pose is converted into body-local geometry on assignment and on `apply()`.
     * The shape keeps this pose across disable and re-enable. Its node keeps the original hierarchy and transform.
     * Attached boxes and polygons retain shear. Circles and capsules stay round, using the radius-axis scale.
     * @zh 显式指定同一场景中的 Box2D 刚体。为空则使用当前节点上的刚体。
     * 赋值和调用 `apply()` 时，将此碰撞体节点的世界姿态换算为目标刚体的局部几何。
     * 之后形状随刚体移动，禁用后重新启用会保留绑定姿态。碰撞体节点沿用原有层级与变换。
     * 绑定的盒形和多边形保留剪切变换。圆形和胶囊按半径方向的缩放计算半径，圆弧保持圆形。
     */
    @type(RigidBody2D)
    get attachedRigidBody (): RigidBody2D | null {
        return this._attachedRigidBody;
    }

    set attachedRigidBody (value: RigidBody2D | null) {
        if (value === this._attachedRigidBody) return;
        this._validateAttachment(value);
        if (this._shape) {
            this._validateSurfaceMaterial();
            this._attachedRigidBody?._removeAttachedCollider(this);
        }
        this._attachedRigidBody = value;
        if (this._shape) {
            if (value) {
                value._addAttachedCollider(this);
            } else {
                this._body = this.getComponent(RigidBody2D);
            }
            this._shape.apply();
        }
    }

    private _validateAttachment (body: RigidBody2D | null): void {
        if (body && selector.id === 'builtin') {
            throw new Error('Collider2D.attachedRigidBody requires a Box2D backend.');
        }
    }

    get impl (): IBaseShape | null {
        return this._shape;
    }

    readonly TYPE: ECollider2DType = ECollider2DType.None;

    /** @engineInternal */
    protected [createShapeKey]? (): IBaseShape;

    /// COMPONENT LIFECYCLE ///

    protected onLoad (): void {
        if (!EDITOR_NOT_IN_PREVIEW) {
            this._validateAttachment(this._attachedRigidBody);
            this._validateSurfaceMaterial();
            if (this._enableHitEvents) this._validateHitEvents();
            this._shape = HAS_BOX2D_V3 && this[createShapeKey] ? this[createShapeKey]() : createShape(this.TYPE);
            this._shape.initialize(this);
            this._attachedRigidBody?._addAttachedCollider(this);

            if (this._shape.onLoad) {
                this._shape.onLoad();
            }

            this._body = this.getComponent(RigidBody2D);
        }
    }

    protected onEnable (): void {
        if (this._shape) {
            this._validateSurfaceMaterial();
            this._shape.onEnable!();
        }
    }

    protected onDisable (): void {
        if (this._shape && this._shape.onDisable) {
            this._shape.onDisable();
        }
    }

    protected onDestroy (): void {
        this._attachedRigidBody?._removeAttachedCollider(this);
        if (this._shape && this._shape.onDestroy) {
            this._shape.onDestroy();
        }
    }

    /**
     * @en
     * If the physics engine is box2d, need to call this function to apply current changes to collider, this will regenerate inner box2d fixtures.
     * @zh
     * 如果物理引擎是 box2d, 需要调用此函数来应用当前 collider 中的修改，调用此函数会重新生成 box2d 的夹具。
     */
    apply (): void {
        if (this._shape && this._shape.apply) {
            this._validateSurfaceMaterial();
            this._shape.apply();
        }
    }

    private _validateHitEvents (): void {
        if (!PhysicsSystem2D.instance.supportsHitEvents) {
            throw new Error('Collider2D.enableHitEvents requires the Box2D v3 backend.');
        }
    }

    private _validateSurfaceMaterial (): void {
        const { rollingResistance, tangentSpeed, frictionCombine, restitutionCombine } = this;
        if (rollingResistance === 0 && tangentSpeed === 0
            && frictionCombine === EPhysicsMaterialCombine2D.Default && restitutionCombine === EPhysicsMaterialCombine2D.Default) {
            return;
        }
        if (!HAS_BOX2D_V3 || !PhysicsSystem2D.instance.supportsSurfaceMaterial) {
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

    /**
     * @en
     * Get the world aabb of the collider.
     * @zh
     * 获取碰撞体的世界坐标系下的包围盒。
     */
    get worldAABB (): Readonly<Rect> {
        if (this._shape) {
            return this._shape.worldAABB;
        }

        return new Rect();
    }

    // protected properties

    protected _shape: IBaseShape | null = null;
    protected _body: RigidBody2D | null = null;

    @serializable
    private _attachedRigidBody: RigidBody2D | null = null;

    @serializable
    protected _group = PhysicsGroup.DEFAULT;
    @serializable
    protected _density = 1.0;
    @serializable
    protected _sensor = false;
    @serializable
    protected _enableHitEvents = false;
    @serializable
    protected _friction = 0.2;
    @serializable
    protected _restitution = 0;
    @serializable
    protected _offset = new Vec2();
}
