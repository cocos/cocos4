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

import b2 from '@cocos/box2d';
import { b2Shape2D } from './shape-2d';
import { BoxCollider2D } from '../../framework';
import { PHYSICS_2D_PTM_RATIO } from '../../framework/physics-types';
import { IBoxShape } from '../../spec/i-physics-shape';
import { Vec2 } from '../../../core';
import { boxAngleInRadians, updateBoxWorldPoints } from '../../framework/utils/box-collider-geometry';

const bodyCenter = new Vec2();

/** @mangle */
export class b2BoxShape extends b2Shape2D implements IBoxShape {
    _worldPoints: Vec2[] = [new Vec2(), new Vec2(), new Vec2(), new Vec2()];
    get worldPoints (): Readonly<Vec2>[] {
        updateBoxWorldPoints(this.collider as BoxCollider2D, this._worldPoints, this._attachedPose);
        return this._worldPoints;
    }

    _createShapes (scaleX: number, scaleY: number, relativePositionX: number, relativePositionY: number): any[] {
        scaleX = Math.abs(scaleX);
        scaleY = Math.abs(scaleY);

        const comp = this.collider as BoxCollider2D;

        const width = comp.size.width / 2 / PHYSICS_2D_PTM_RATIO * scaleX;
        const height = comp.size.height / 2 / PHYSICS_2D_PTM_RATIO * scaleY;
        const pose = this._attachedPose;
        const shape = new b2.PolygonShape();
        if (pose?.sheared) {
            const vertices = pose.getBoxVertices(comp).map((point) => new b2.Vec2(point.x, point.y));
            shape.Set(vertices, vertices.length);
            return [shape];
        }
        const center = pose
            ? pose.toBodyPoint(bodyCenter, comp.offset.x, comp.offset.y)
            : bodyCenter.set(relativePositionX + comp.offset.x * scaleX, relativePositionY + comp.offset.y * scaleY);
        const fixtureAngle = (pose?.angle ?? 0) + boxAngleInRadians(comp);
        const offsetX = center.x / PHYSICS_2D_PTM_RATIO;
        const offsetY = center.y / PHYSICS_2D_PTM_RATIO;

        shape.SetAsBox(width, height, new b2.Vec2(offsetX, offsetY), fixtureAngle);

        return [shape];
    }
}
