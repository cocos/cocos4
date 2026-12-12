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

import { Quat, Rect, toRadian, Vec3 } from '../../../core';
import type { IVec2Like, Vec2 } from '../../../core';
import type { Node } from '../../../scene-graph';
import type { BoxCollider2D } from '../components/colliders/box-collider-2d';
import type { AttachedColliderPose } from './attached-collider-pose';

const euler = new Vec3();
const bounds = new Rect();
const center = { x: 0, y: 0 };

export function getWorldAngle2D (node: Node): number {
    Quat.toEulerInYXZOrder(euler, node.worldRotation);
    return toRadian(euler.z);
}

export function boxAngleInRadians (collider: BoxCollider2D): number {
    return toRadian(collider.angle % 360);
}

export function setBoxCorners (points: readonly Vec2[], x: number, y: number, halfWidth: number, halfHeight: number, angle: number): void {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const widthX = cos * halfWidth;
    const widthY = sin * halfWidth;
    const heightX = -sin * halfHeight;
    const heightY = cos * halfHeight;

    points[0].set(x - widthX - heightX, y - widthY - heightY);
    points[1].set(x - widthX + heightX, y - widthY + heightY);
    points[2].set(x + widthX + heightX, y + widthY + heightY);
    points[3].set(x + widthX - heightX, y + widthY - heightY);
}

export function getPlanarWorldPoint<Out extends IVec2Like> (out: Out, node: Node, point: IVec2Like, worldAngle: number, unsignedScale = false): Out {
    const { worldPosition, worldScale } = node;
    const x = point.x * (unsignedScale ? Math.abs(worldScale.x) : worldScale.x);
    const y = point.y * (unsignedScale ? Math.abs(worldScale.y) : worldScale.y);
    const cos = Math.cos(worldAngle);
    const sin = Math.sin(worldAngle);
    out.x = worldPosition.x + cos * x - sin * y;
    out.y = worldPosition.y + sin * x + cos * y;
    return out;
}

export function updateBoxWorldPoints (
    collider: BoxCollider2D,
    points: readonly Vec2[],
    attachedPose?: AttachedColliderPose | null,
    unsignedOffsetScale = false,
): void {
    const { node, offset, size } = collider;
    const angle = boxAngleInRadians(collider);
    if (attachedPose || angle === 0) {
        bounds.set(offset.x - size.width / 2, offset.y - size.height / 2, size.width, size.height);
        if (attachedPose) {
            attachedPose.toWorldBoxPoints(bounds, points, angle);
        } else {
            bounds.transformMat4ToPoints(node.worldMatrix, points[0], points[1], points[2], points[3]);
        }
        return;
    }

    const worldAngle = getWorldAngle2D(node);
    getPlanarWorldPoint(center, node, offset, worldAngle, unsignedOffsetScale);
    setBoxCorners(
        points,
        center.x,
        center.y,
        Math.abs(node.worldScale.x * size.width) / 2,
        Math.abs(node.worldScale.y * size.height) / 2,
        worldAngle + angle,
    );
}
