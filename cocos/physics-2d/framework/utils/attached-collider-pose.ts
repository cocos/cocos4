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

import { Quat, toRadian, Vec3 } from '../../../core';
import type { IVec2Like, Rect, Vec2 } from '../../../core';
import type { Node } from '../../../scene-graph';
import type { RigidBody2D } from '../components/rigid-body-2d';

const euler = new Vec3();

function getWorldAngle (node: Node): number {
    Quat.toEulerInYXZOrder(euler, node.worldRotation);
    return toRadian(euler.z);
}

/** The authored collider TRS expressed in the rigid body's unscaled coordinates. */
export class AttachedColliderPose {
    readonly angle: number;
    readonly scaleX: number;
    readonly scaleY: number;
    private readonly _x: number;
    private readonly _y: number;
    private readonly _cos: number;
    private readonly _sin: number;

    constructor (colliderNode: Node, private readonly _body: RigidBody2D) {
        const ownerNode = _body.node;
        const bodyAngle = getWorldAngle(ownerNode);
        const deltaX = colliderNode.worldPosition.x - ownerNode.worldPosition.x;
        const deltaY = colliderNode.worldPosition.y - ownerNode.worldPosition.y;
        const cos = Math.cos(bodyAngle);
        const sin = Math.sin(bodyAngle);
        this._x = cos * deltaX + sin * deltaY;
        this._y = -sin * deltaX + cos * deltaY;

        this.angle = getWorldAngle(colliderNode) - bodyAngle;
        this._cos = Math.cos(this.angle);
        this._sin = Math.sin(this.angle);
        this.scaleX = colliderNode.worldScale.x;
        this.scaleY = colliderNode.worldScale.y;
    }

    toBodyPoint<Out extends IVec2Like> (out: Out, x: number, y: number): Out {
        const scaledX = x * this.scaleX;
        const scaledY = y * this.scaleY;
        out.x = this._x + this._cos * scaledX - this._sin * scaledY;
        out.y = this._y + this._sin * scaledX + this._cos * scaledY;
        return out;
    }

    toWorldPoint<Out extends IVec2Like> (out: Out, x: number, y: number): Out {
        this.toBodyPoint(out, x, y);
        return this._body.getWorldPoint(out, out);
    }

    toWorldBoxPoints (rect: Rect, points: readonly Vec2[]): void {
        const { x, y, width, height } = rect;
        this.toWorldPoint(points[0], x, y);
        this.toWorldPoint(points[1], x, y + height);
        this.toWorldPoint(points[2], x + width, y + height);
        this.toWorldPoint(points[3], x + width, y);
    }
}
