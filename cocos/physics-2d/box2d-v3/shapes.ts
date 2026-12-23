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

import type { Graphics } from '../../2d/components/graphics';
import { Rect, Vec2, warn } from '../../core';
import type { IVec2Like } from '../../core';
import { Node } from '../../scene-graph';
import { ECapsuleDirection2D, PhysicsGroup2D, PhysicsSystem2D, PHYSICS_2D_PTM_RATIO, RigidBody2D } from '../framework';
import type { BoxCollider2D, CapsuleCollider2D, CircleCollider2D, Collider2D, PolygonCollider2D } from '../framework';
import { ConvexPartition } from '../framework/utils/polygon-partition';
import { AttachedColliderPose } from '../framework/utils/attached-collider-pose';
import type { IBox2D3Shape } from '../spec/i-box2d-v3';
import type { IBoxShape, ICircleShape, IPolygonShape } from '../spec/i-physics-shape';
import type { Box2D3World } from './physics-world';
import { Box2D3RigidBody, nodeAngle } from './rigid-body';
import { boxAngleInRadians } from '../framework/utils/box-collider-geometry';

const PTM = PHYSICS_2D_PTM_RATIO;
const MAX_POLYGON_VERTICES = 8;
const bodyPoint = new Vec2();
type ShapeMaterial = [density: number, friction: number, restitution: number, sensor: number, category: number, mask: number];

export abstract class Box2D3Shape implements IBox2D3Shape {
    protected _world!: Box2D3World;
    protected _body = 0;
    protected _attachedPose: AttachedColliderPose | null = null;
    private _component!: Collider2D;
    private _owner: Box2D3RigidBody | null = null;
    private _enabled = false;
    private readonly _shapes: number[] = [];
    private readonly _rect = new Rect();

    get impl (): readonly number[] { return this._shapes; }
    get collider (): Collider2D { return this._component; }
    get rigidBody (): RigidBody2D | null { return this._owner?.rigidBody ?? null; }
    get isActive (): boolean { return this._shapes.length !== 0 && (this._owner?.isActive() ?? true); }

    initialize (component: Collider2D): void {
        this._component = component;
        component._box2dV3._owner = component;
        this._world = PhysicsSystem2D.instance.physicsWorld as Box2D3World;
    }

    onEnable (): void {
        this._enabled = true;
        PhysicsSystem2D.instance._callAfterStep(this, this._update);
    }

    onDisable (): void {
        this._enabled = false;
        PhysicsSystem2D.instance._callAfterStep(this, this._update);
    }

    start (): void {
        if (!this._body && this._enabled) this.apply();
    }

    onDestroy (): void {
        this._enabled = false;
        PhysicsSystem2D.instance._callAfterStep(this, this.detach);
    }

    apply (): void {
        this._attachedPose = AttachedColliderPose.capture(this._component);
        PhysicsSystem2D.instance._callAfterStep(this, this._update);
    }

    private _update (): void {
        this.detach();
        if (!this._enabled) {
            this._world.flushRemovedContacts(this._component);
        } else if (this._world.impl && this._component.isValid) {
            this._attach();
        }
    }

    private _attach (): void {
        const component = this._component;
        const rigidBody = component.attachedRigidBody ? component.body : component.getComponent(RigidBody2D);
        if (rigidBody) {
            const owner = rigidBody.impl;
            if (!(owner instanceof Box2D3RigidBody) || !owner.impl) return;
            this._owner = owner;
            this._body = owner.impl;
            this._attachedPose ??= AttachedColliderPose.capture(component);
            owner.addShape(this);
        } else if (component.attachedRigidBody) {
            return;
        } else {
            const position = component.node.worldPosition;
            this._body = this._world.api.b2v3_bodyCreate(this._world.impl, 0, position.x / PTM, position.y / PTM, nodeAngle(component.node));
            if (!this._body) throw new Error('Box2D v3 failed to allocate a static collider body.');
            this._world.staticShapes.add(this);
        }
        const category = this._category();
        const scaleX = this._attachedPose?.scaleX ?? component.node.worldScale.x;
        const scaleY = this._attachedPose?.scaleY ?? component.node.worldScale.y;
        this._createShapes(scaleX / PTM, scaleY / PTM, [
            component.density,
            component.friction,
            component.restitution,
            Number(component.sensor),
            category,
            PhysicsSystem2D.instance.collisionMatrix[category] ?? 0,
        ]);
    }

    detach (): void {
        if (!this._body) return;
        for (const id of this._shapes) {
            this._world.removeShape(id);
            this._world.api.b2v3_shapeDestroy(id);
        }
        this._shapes.length = 0;
        if (this._owner) {
            this._owner.removeShape(this);
            this._owner = null;
        } else {
            this._world.staticShapes.delete(this);
            this._world.api.b2v3_bodyDestroy(this._body);
        }
        this._body = 0;
    }

    syncSceneToPhysics (): void {
        const node = this._component.node;
        const dirty = node.hasChangedFlags;
        if (dirty & Node.TransformBit.SCALE) {
            this.apply();
        } else if (dirty & (Node.TransformBit.POSITION | Node.TransformBit.ROTATION)) {
            const position = node.worldPosition;
            this._world.api.b2v3_bodySetTransform(this._body, position.x / PTM, position.y / PTM, nodeAngle(node));
        }
    }

    onGroupChanged (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this._applyFilter);
    }

    onHitEventsChanged (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this._applyHitEvents);
    }

    private _applyHitEvents (): void {
        const enabled = Number(this._component._box2dV3.enableHitEvents);
        for (const id of this._shapes) this._world.api.b2v3_shapeEnableHitEvents(id, enabled);
    }

    private _applyFilter (): void {
        const category = this._category();
        const mask = PhysicsSystem2D.instance.collisionMatrix[category] ?? 0;
        for (const id of this._shapes) this._world.api.b2v3_shapeSetFilter(id, category, mask);
    }

    private _category (): number {
        const group = this._component.group;
        return group === PhysicsGroup2D.DEFAULT ? this._owner?.rigidBody.group ?? group : group;
    }

    protected _addShape (id: number): void {
        if (id) {
            this._shapes.push(id);
            if (this._component._box2dV3.enableHitEvents) this._world.api.b2v3_shapeEnableHitEvents(id, 1);
            this._world.addShape(id, this);
            const { rollingResistance, tangentSpeed, frictionCombine, restitutionCombine } = this._component._box2dV3;
            if (rollingResistance || tangentSpeed || frictionCombine || restitutionCombine) {
                this._world.api.b2v3_shapeSetMaterial(id, rollingResistance, tangentSpeed, frictionCombine, restitutionCombine);
            }
        } else {
            warn(`[Box2D v3] Invalid collider geometry on ${this._component.node.name}.`);
        }
    }

    get worldAABB (): Readonly<Rect> {
        if (this._shapes.length === 0) {
            this._rect.set(0, 0, 0, 0);
            return this._rect;
        }
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const id of this._shapes) {
            this._world.api.b2v3_shapeReadAABB(id, this._world.scratch);
            const values = this._world.floats;
            minX = Math.min(minX, values[0]);
            minY = Math.min(minY, values[1]);
            maxX = Math.max(maxX, values[2]);
            maxY = Math.max(maxY, values[3]);
        }
        this._rect.set(minX * PTM, minY * PTM, (maxX - minX) * PTM, (maxY - minY) * PTM);
        return this._rect;
    }

    protected _toBodyPoint (out: Vec2, x: number, y: number, scaleX: number, scaleY: number): Vec2 {
        if (this._attachedPose) {
            return this._attachedPose.toBodyPoint(out, x, y).multiplyScalar(1 / PTM);
        }
        return out.set(x * scaleX, y * scaleY);
    }

    protected abstract _createShapes (scaleX: number, scaleY: number, material: ShapeMaterial): void;
    abstract drawDebug (graphics: Graphics): void;
}

function setBoxCorners (points: readonly Vec2[], x: number, y: number, halfWidth: number, halfHeight: number, angle: number): void {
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

export class Box2D3BoxShape extends Box2D3Shape implements IBoxShape {
    private readonly _points = [new Vec2(), new Vec2(), new Vec2(), new Vec2()];

    get worldPoints (): readonly Vec2[] {
        const collider = this.collider as BoxCollider2D;
        if (this._attachedPose) {
            this._attachedPose.toWorldBoxPoints(collider, this._points);
            return this._points;
        }

        const { node, offset, size } = collider;
        const { worldPosition, worldScale } = node;
        const angle = nodeAngle(node);
        const center = this._points[0].set(offset.x * worldScale.x, offset.y * worldScale.y).rotate(angle);
        setBoxCorners(
            this._points,
            worldPosition.x + center.x,
            worldPosition.y + center.y,
            Math.abs(size.width * worldScale.x) / 2,
            Math.abs(size.height * worldScale.y) / 2,
            angle + boxAngleInRadians(collider),
        );
        return this._points;
    }

    protected _createShapes (scaleX: number, scaleY: number, material: ShapeMaterial): void {
        const collider = this.collider as BoxCollider2D;
        const { offset, size } = collider;
        const width = Math.abs(size.width * scaleX) / 2;
        const height = Math.abs(size.height * scaleY) / 2;
        if (width > 0 && height > 0) {
            if (this._attachedPose?.sheared) {
                const vertices = this._attachedPose.getBoxVertices(collider);
                const values = this._world.floats;
                for (let i = 0; i < vertices.length; ++i) {
                    values[2 * i] = vertices[i].x;
                    values[2 * i + 1] = vertices[i].y;
                }
                this._addShape(this._world.api.b2v3_shapePolygon(this._body, this._world.scratch, vertices.length, ...material));
                return;
            }
            const center = this._toBodyPoint(bodyPoint, offset.x, offset.y, scaleX, scaleY);
            const angle = (this._attachedPose?.angle ?? 0) + boxAngleInRadians(collider);
            this._addShape(this._world.api.b2v3_shapeBox(this._body, center.x, center.y, width, height, angle, ...material));
        }
    }

    drawDebug (graphics: Graphics): void {
        drawPolyline(graphics, this.worldPoints);
    }
}

export class Box2D3CircleShape extends Box2D3Shape implements ICircleShape {
    private readonly _point = new Vec2();

    get worldPosition (): Vec2 {
        const { node, offset } = this.collider;
        const pose = this._attachedPose;
        return pose ? pose.toWorldPoint(this._point, offset.x, offset.y) : Vec2.transformMat4(this._point, offset, node.worldMatrix);
    }

    get worldRadius (): number {
        const { radius, node } = this.collider as CircleCollider2D;
        return radius * Math.abs(this._attachedPose?.scaleX ?? node.worldScale.x);
    }

    protected _createShapes (scaleX: number, scaleY: number, material: ShapeMaterial): void {
        const { offset, radius } = this.collider as CircleCollider2D;
        const scaledRadius = radius * Math.abs(scaleX);
        if (scaledRadius > 0) {
            const center = this._toBodyPoint(bodyPoint, offset.x, offset.y, scaleX, scaleY);
            this._addShape(this._world.api.b2v3_shapeCircle(this._body, center.x, center.y, scaledRadius, ...material));
        }
    }

    drawDebug (graphics: Graphics): void {
        const center = this.worldPosition;
        graphics.circle(center.x, center.y, this.worldRadius);
    }
}

export class Box2D3CapsuleShape extends Box2D3Shape {
    private readonly _ends = [new Vec2(), new Vec2()];
    private _radius = 0;

    protected _createShapes (scaleX: number, scaleY: number, material: ShapeMaterial): void {
        const { direction, height, offset, radius } = this.collider as CapsuleCollider2D;
        const horizontal = direction === ECapsuleDirection2D.HORIZONTAL;
        const scaledRadius = radius * Math.abs(horizontal ? scaleY : scaleX);
        const halfSegment = Math.max(0, height / 2 - radius);
        const dx = horizontal ? halfSegment : 0;
        const dy = horizontal ? 0 : halfSegment;
        const [start, end] = this._ends;
        this._toBodyPoint(start, offset.x - dx, offset.y - dy, scaleX, scaleY);
        this._toBodyPoint(end, offset.x + dx, offset.y + dy, scaleX, scaleY);
        if (!(scaledRadius > 0) || ![start.x, start.y, end.x, end.y, scaledRadius].every(Number.isFinite)) return;
        this._radius = scaledRadius * PTM;
        this._addShape(this._world.api.b2v3_shapeCapsule(this._body, start.x, start.y, end.x, end.y, scaledRadius, ...material));
    }

    drawDebug (graphics: Graphics): void {
        if (!this.isActive) return;
        this._world.api.b2v3_bodyReadTransform(this._body, this._world.scratch);
        const pose = this._world.floats;
        const cos = Math.cos(pose[2]);
        const sin = Math.sin(pose[2]);
        const [start, end] = this._ends;
        if (start.equals(end)) {
            graphics.circle((pose[0] + cos * start.x - sin * start.y) * PTM, (pose[1] + sin * start.x + cos * start.y) * PTM, this._radius);
            return;
        }

        const arcStart = pose[2] + Math.atan2(end.y - start.y, end.x - start.x) + Math.PI / 2;
        const divisions = 8;
        for (let cap = 0; cap < this._ends.length; ++cap) {
            const center = this._ends[cap];
            const x = (pose[0] + cos * center.x - sin * center.y) * PTM;
            const y = (pose[1] + sin * center.x + cos * center.y) * PTM;
            for (let i = 0; i <= divisions; ++i) {
                const angle = arcStart + (cap + i / divisions) * Math.PI;
                const px = x + Math.cos(angle) * this._radius;
                const py = y + Math.sin(angle) * this._radius;
                if (cap === 0 && i === 0) graphics.moveTo(px, py);
                else graphics.lineTo(px, py);
            }
        }
        graphics.close();
    }
}

export class Box2D3PolygonShape extends Box2D3Shape implements IPolygonShape {
    private readonly _points: Vec2[] = [];

    get worldPoints (): readonly Vec2[] {
        const { node, offset, points } = this.collider as PolygonCollider2D;
        const matrix = node.worldMatrix;
        for (let i = 0; i < points.length; ++i) {
            const point = this._points[i] ?? (this._points[i] = new Vec2());
            const x = points[i].x + offset.x;
            const y = points[i].y + offset.y;
            if (this._attachedPose) {
                this._attachedPose.toWorldPoint(point, x, y);
            } else {
                Vec2.transformMat4(point, point.set(x, y), matrix);
            }
        }
        this._points.length = points.length;
        return this._points;
    }

    protected _createShapes (scaleX: number, scaleY: number, material: ShapeMaterial): void {
        if (!scaleX || !scaleY) return;
        const { node, offset, points } = this.collider as PolygonCollider2D;
        // Partition may reverse its input. Do not mutate serialized points when applying changes.
        const input = points.slice();
        if (input.length && input[0].equals(input[input.length - 1])) input.pop();
        if (input.length < 3) return;
        const polygons = ConvexPartition(input);
        if (!polygons) {
            warn(`[Box2D v3] Could not partition polygon on ${node.name}.`);
            return;
        }
        for (const polygon of polygons) {
            // Split a convex polygon around its first vertex while preserving every edge.
            const stride = MAX_POLYGON_VERTICES - 2;
            for (let begin = 1; begin < polygon.length - 1; begin += stride) {
                const vertices = [polygon[0], ...polygon.slice(begin, begin + stride + 1)];
                const values = this._world.floats;
                for (let i = 0; i < vertices.length; ++i) {
                    const point = this._toBodyPoint(bodyPoint, vertices[i].x + offset.x, vertices[i].y + offset.y, scaleX, scaleY);
                    values[i * 2] = point.x;
                    values[i * 2 + 1] = point.y;
                }
                this._addShape(this._world.api.b2v3_shapePolygon(this._body, this._world.scratch, vertices.length, ...material));
            }
        }
    }

    drawDebug (graphics: Graphics): void {
        drawPolyline(graphics, this.worldPoints);
    }
}

function drawPolyline (graphics: Graphics, points: readonly IVec2Like[]): void {
    if (!points.length) return;
    graphics.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; ++i) graphics.lineTo(points[i].x, points[i].y);
    graphics.close();
}
