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

import { CCFloat, Vec2, Size, _decorator } from '../../../../core';
import { Collider2D } from './collider-2d';
import { ECollider2DType } from '../../physics-types';
import { IBoxShape } from '../../../spec/i-physics-shape';
import { help, serializable, tooltip, type } from '../../../../core/data/decorators';

const { ccclass, menu } = _decorator;

@ccclass('cc.BoxCollider2D')
@help('i18n:cc.BoxCollider2D')
@menu('Physics2D/Colliders/BoxCollider2D')
export class BoxCollider2D extends Collider2D {
    @serializable
    private _size = new Size(1, 1);
    @serializable
    private _angle = 0;

    /**
     * @en Box size.
     * @zh 包围盒大小。
     */
    @type(Size)
    @tooltip('i18n:physics2d.collider.size')
    get size (): Size {
        return this._size;
    }
    set size (v) {
        this._size = v;
    }

    /**
     * @en Local Z rotation of this box about its offset, in degrees, applied after scaling.
     * A bodyless Box2D v2 box applies this angle to its ground-body fixture.
     * Call `apply()` after changing the angle on a live Box2D collider.
     * @zh 盒形缩放后绕自身偏移位置的局部 Z 轴旋转，单位为度。
     * Box2D v2 中，未绑定刚体的盒形将此角度应用于静态地面刚体上的夹具。
     * 运行时修改 Box2D 碰撞体的角度后，请调用 `apply()`。
     */
    @type(CCFloat)
    get angle (): number {
        return this._angle;
    }

    set angle (value: number) {
        if (!Number.isFinite(value)) throw new RangeError('BoxCollider2D.angle must be finite.');
        this._angle = value;
    }

    /**
     * @en Get world points.
     * @zh 世界坐标下 BoX 的四个点。
     */
    get worldPoints (): readonly Readonly<Vec2>[] {
        if (this._shape) {
            return (this._shape as IBoxShape).worldPoints;
        }
        return [];
    }

    readonly TYPE = ECollider2DType.BOX;
}
