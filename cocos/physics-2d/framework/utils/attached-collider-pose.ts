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

import { Quat, toRadian, Vec2, Vec3 } from '../../../core';
import type { IVec2Like } from '../../../core';
import type { Node } from '../../../scene-graph';
import type { BoxCollider2D } from '../components/colliders/box-collider-2d';
import type { Collider2D } from '../components/colliders/collider-2d';
import type { RigidBody2D } from '../components/rigid-body-2d';
import { PHYSICS_2D_PTM_RATIO } from '../physics-types';
import { boxAngleInRadians, rotateBoxPoints } from './box-collider-geometry';

const euler = new Vec3();
const boxVertices = [new Vec2(), new Vec2(), new Vec2(), new Vec2()];

/** A snapshot of the collider's affine transform in the rigid body's unscaled coordinates. */
export class AttachedColliderPose {
    readonly angle: number;
    readonly scaleX: number;
    readonly scaleY: number;
    readonly sheared: boolean;
    private readonly _x: number;
    private readonly _y: number;
    private readonly _xx: number;
    private readonly _xy: number;
    private readonly _yx: number;
    private readonly _yy: number;

    /** Refresh on assignment or apply(). Disabling a collider only removes its fixtures. */
    static capture (collider: Collider2D): AttachedColliderPose | null {
        const body = collider.body;
        return body?.impl?.impl && body.node !== collider.node ? new AttachedColliderPose(collider.node, body) : null;
    }

    private constructor (colliderNode: Node, private readonly _body: RigidBody2D) {
        const ownerNode = _body.node;
        Quat.toEulerInYXZOrder(euler, ownerNode.worldRotation);
        const bodyAngle = toRadian(euler.z);
        const m = colliderNode.worldMatrix;
        const deltaX = m.m12 - ownerNode.worldPosition.x;
        const deltaY = m.m13 - ownerNode.worldPosition.y;
        const cos = Math.cos(bodyAngle);
        const sin = Math.sin(bodyAngle);
        this._x = cos * deltaX + sin * deltaY;
        this._y = -sin * deltaX + cos * deltaY;

        // Strip only the body's rotation. Reconstructing from worldRotation and worldScale
        // loses the shear introduced by a rotated child of a non-uniformly scaled parent.
        this._xx = cos * m.m00 + sin * m.m01;
        this._xy = -sin * m.m00 + cos * m.m01;
        this._yx = cos * m.m04 + sin * m.m05;
        this._yy = -sin * m.m04 + cos * m.m05;
        this.scaleX = colliderNode.worldScale.x;
        this.scaleY = colliderNode.worldScale.y;
        const signX = Math.sign(this.scaleX);
        this.angle = Math.atan2(signX * this._xy, signX * this._xx);
        this.sheared = Math.abs(this._xx * this._yx + this._xy * this._yy) > 1e-6 * Math.abs(this.scaleX * this.scaleY);
    }

    toBodyPoint<Out extends IVec2Like> (out: Out, x: number, y: number): Out {
        out.x = this._x + this._xx * x + this._yx * y;
        out.y = this._y + this._xy * x + this._yy * y;
        return out;
    }

    toWorldPoint<Out extends IVec2Like> (out: Out, x: number, y: number): Out {
        this.toBodyPoint(out, x, y);
        return this._body.getWorldPoint(out, out);
    }

    private _toBodyBoxPoints (collider: BoxCollider2D, points: readonly Vec2[]): void {
        const { offset: { x, y }, size } = collider;
        // Preserve the established corner order even under mirrored transforms.
        const hx = Math.sign(this.scaleX) * size.width / 2;
        const hy = Math.sign(this.scaleY) * size.height / 2;
        this.toBodyPoint(points[0], x - hx, y - hy);
        this.toBodyPoint(points[1], x - hx, y + hy);
        this.toBodyPoint(points[2], x + hx, y + hy);
        this.toBodyPoint(points[3], x + hx, y - hy);
        rotateBoxPoints(points, boxAngleInRadians(collider));
    }

    /** Temporary solver vertices, consumed synchronously while constructing a sheared box. */
    getBoxVertices (collider: BoxCollider2D): readonly Vec2[] {
        this._toBodyBoxPoints(collider, boxVertices);
        for (const point of boxVertices) point.multiplyScalar(1 / PHYSICS_2D_PTM_RATIO);
        return boxVertices;
    }

    toWorldBoxPoints (collider: BoxCollider2D, points: readonly Vec2[]): void {
        this._toBodyBoxPoints(collider, points);
        for (const point of points) this._body.getWorldPoint(point, point);
    }
}
