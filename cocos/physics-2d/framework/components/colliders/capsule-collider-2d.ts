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

import { CCFloat, Enum, _decorator } from '../../../../core';
import { serializable, tooltip, type } from '../../../../core/data/decorators';
import type { IBaseShape } from '../../../spec/i-physics-shape';
import { createShapeKey, selector } from '../../physics-selector';
import { Collider2D } from './collider-2d';

const { ccclass, menu } = _decorator;

/**
 * @en The axis of a 2D capsule in local space.
 * @zh 2D 胶囊在本地空间中的轴向。
 */
export enum ECapsuleDirection2D {
    HORIZONTAL,
    VERTICAL,
}
Enum(ECapsuleDirection2D);

/**
 * @en A capsule collider supported by Box2D v3. Call `apply()` after editing its geometry at runtime.
 * Use `instanceof CapsuleCollider2D` to identify a capsule. Its inherited `TYPE` is `ECollider2DType.None`.
 * With non-uniform scale, the axis scales the segment between the end centers and the perpendicular axis scales the radius.
 * @zh Box2D v3 支持的胶囊碰撞体。运行时修改几何属性后请调用 `apply()`。
 * 使用 `instanceof CapsuleCollider2D` 识别胶囊。继承的 `TYPE` 为 `ECollider2DType.None`。
 * 非均匀缩放时，沿胶囊轴向缩放两个端部圆心之间的线段，沿垂直方向缩放圆弧半径。
 */
@ccclass('cc.CapsuleCollider2D')
@menu('Physics2D/Colliders/CapsuleCollider2D')
export class CapsuleCollider2D extends Collider2D {
    @serializable
    private _radius = 0.5;

    @serializable
    private _height = 2;

    @serializable
    private _direction = ECapsuleDirection2D.VERTICAL;

    /**
     * @en The radius of the rounded ends, in local units.
     * @zh 端部圆弧半径，使用本地坐标单位。
     */
    @type(CCFloat)
    @tooltip('i18n:physics2d.collider.capsuleRadius')
    get radius (): number {
        return this._radius;
    }
    set radius (value) {
        this._radius = Math.max(0, value);
    }

    /**
     * @en The total extent along the capsule axis, including both rounded ends, in local units.
     * A height at or below twice the radius produces a circle.
     * @zh 沿胶囊轴向的总长度，含两端圆弧，使用本地坐标单位。
     * 此值小于或等于直径时使用圆形。
     */
    @type(CCFloat)
    @tooltip('i18n:physics2d.collider.capsuleHeight')
    get height (): number {
        return this._height;
    }
    set height (value) {
        this._height = Math.max(0, value);
    }

    /**
     * @en The capsule direction in local space.
     * @zh 本地坐标系中的胶囊方向。
     */
    @type(ECapsuleDirection2D)
    @tooltip('i18n:physics2d.collider.capsuleDirection')
    get direction (): ECapsuleDirection2D {
        return this._direction;
    }
    set direction (value) {
        if (value === ECapsuleDirection2D.HORIZONTAL || value === ECapsuleDirection2D.VERTICAL) {
            this._direction = value;
        }
    }

    /** @engineInternal */
    protected [createShapeKey] (): IBaseShape {
        const { CapsuleShape } = selector.wrapper as { CapsuleShape?: new () => IBaseShape };
        if (selector.id !== 'box2d-v3' || !CapsuleShape) {
            throw new Error('CapsuleCollider2D requires the Box2D v3 backend.');
        }
        return new CapsuleShape();
    }
}
