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
import type { Vec2 } from '../../../core';
import type { Node } from '../../../scene-graph';
import type { BoxCollider2D } from '../components/colliders/box-collider-2d';
import type { AttachedColliderPose } from './attached-collider-pose';

const euler = new Vec3();
const bounds = new Rect();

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

export function updateBoxWorldPoints (
    collider: BoxCollider2D,
    points: readonly Vec2[],
    attachedPose?: AttachedColliderPose | null,
): void {
    if (attachedPose) {
        attachedPose.toWorldBoxPoints(collider, points);
        return;
    }
    const { node, offset, size } = collider;
    bounds.set(offset.x - size.width / 2, offset.y - size.height / 2, size.width, size.height);
    bounds.transformMat4ToPoints(node.worldMatrix, points[0], points[1], points[2], points[3]);
    rotateBoxPoints(points, boxAngleInRadians(collider));
}

export function rotateBoxPoints (points: readonly Vec2[], angle: number): void {
    if (angle === 0) return;

    // Preserve the transformed offset and shape, including under nonuniform parent scaling.
    const centerX = (points[0].x + points[2].x) / 2;
    const centerY = (points[0].y + points[2].y) / 2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    for (const point of points) {
        const x = point.x - centerX;
        const y = point.y - centerY;
        point.set(centerX + cos * x - sin * y, centerY + sin * x + cos * y);
    }
}
