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

import { BuiltinShape2D } from './shape-2d';
import { Vec2, Rect } from '../../../core';
import { BoxCollider2D } from '../../framework';
import Intersection2D from '../intersection-2d';
import { updateBoxWorldPoints } from '../../framework/utils/box-collider-geometry';

/** @mangle */
export class BuiltinBoxShape extends BuiltinShape2D {
    private _worldPoints = [new Vec2(), new Vec2(), new Vec2(), new Vec2()];
    get worldPoints (): Readonly<Vec2[]> {
        return this._worldPoints;
    }

    update (): void {
        const aabb = this._worldAabb;

        const [wp0, wp1, wp2, wp3] = this._worldPoints;
        updateBoxWorldPoints(this.collider as BoxCollider2D, this._worldPoints);

        const minx = Math.min(wp0.x, wp1.x, wp2.x, wp3.x);
        const miny = Math.min(wp0.y, wp1.y, wp2.y, wp3.y);
        const maxx = Math.max(wp0.x, wp1.x, wp2.x, wp3.x);
        const maxy = Math.max(wp0.y, wp1.y, wp2.y, wp3.y);

        aabb.x = minx;
        aabb.y = miny;
        aabb.width = maxx - minx;
        aabb.height = maxy - miny;
    }

    containsPoint (p: Vec2): boolean {
        if (!this.worldAABB.contains(p)) {
            return false;
        }
        return Intersection2D.pointInPolygon(p, this.worldPoints);
    }
    intersectsRect (rect: Rect): boolean {
        if (!this.worldAABB.intersects(rect)) {
            return false;
        }
        return Intersection2D.rectPolygon(rect, this.worldPoints);
    }
}
