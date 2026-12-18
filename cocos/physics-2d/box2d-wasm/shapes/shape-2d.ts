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

import { B2, getImplPtr, addImplPtrReference, addImplPtrReferenceWASM, removeImplPtrReference,
    removeImplPtrReferenceWASM,
    B2ObjectType } from '../instantiated';
import { IBaseShape } from '../../spec/i-physics-shape';
import { Collider2D, ECollider2DType, PhysicsSystem2D, PHYSICS_2D_PTM_RATIO, RigidBody2D } from '../../../../exports/physics-2d-framework';
import { Rect, Vec3 } from '../../../core';
import { B2PhysicsWorld } from '../physics-world';
import { PhysicsGroup } from '../../../physics/framework/physics-enum';
import { AttachedColliderPose } from '../../framework/utils/attached-collider-pose';

const tempFilter = { categoryBits: 0, maskBits: 0, groupIndex: 0 };// new B2.Filter();
const lowerBound = { x: 0, y: 0 };
const upperBound = { x: 0, y: 0 };

function getFilter (shape: B2Shape2D): B2.Filter {
    const comp = shape.collider;
    if (comp.body) {
        tempFilter.categoryBits = (comp.group as PhysicsGroup) === PhysicsGroup.DEFAULT ? comp.body.group : comp.group;
    } else {
        tempFilter.categoryBits = comp.group;
    }
    tempFilter.maskBits = PhysicsSystem2D.instance.collisionMatrix[tempFilter.categoryBits];
    return tempFilter;
}

/** @mangle */
export class B2Shape2D implements IBaseShape {
    protected _shapes: number[] = [];
    protected _fixtures: number[] = [];//B2.Fixture ptr

    protected _collider: Collider2D | null = null;
    protected _body: B2.Body | null = null;
    protected _attachedPose: AttachedColliderPose | null = null;

    private _inited = false;
    private _destroying = false;
    private _explicitlyAttached = false;
    private _rigidBody: RigidBody2D | null = null;

    private _rect = new Rect();

    get impl (): number[] {
        return this._shapes;
    }

    get collider (): Collider2D {
        return this._collider!;
    }

    get rigidBody (): RigidBody2D | null {
        return this._rigidBody;
    }

    initialize (comp: Collider2D): void {
        this._collider = comp;
    }

    onLoad (): void {
        //empty
    }

    onEnable (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this._init, !!this.collider.attachedRigidBody);
    }

    onDisable (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this.destroy, this._explicitlyAttached);
    }

    start (): void {
        //empty
    }

    onGroupChanged (): void {
        const filter = getFilter(this);
        this._fixtures.forEach((f): void => {
            B2.FixtureSetFilterData(f, filter);
        });
    }

    apply (): void {
        this._attachedPose = AttachedColliderPose.capture(this.collider);
        // A synchronous END_CONTACT listener can change the target while a fixture is removed.
        // The current rebuild reads that latest target after the old fixture is gone.
        if (this._destroying) return;
        if (this._explicitlyAttached || this.collider.attachedRigidBody) {
            // Only explicit attachments defer fixture changes during manual steps.
            PhysicsSystem2D.instance._callAfterStep(this, this._rebuild, true);
        } else {
            this._rebuild();
        }
    }

    private _rebuild (): void {
        this.destroy();
        if (this.collider.enabledInHierarchy) {
            this._init();
        }
    }

    get worldAABB (): Readonly<Rect> {
        if (!this._fixtures.length && this._collider?.attachedRigidBody) {
            this._rect.set(0, 0, 0, 0);
            return this._rect;
        }
        const MAX = 10e6;

        let minX = MAX; let minY = MAX;
        let maxX = -MAX; let maxY = -MAX;

        const fixtures = this._fixtures;
        for (let i = 0; i < fixtures.length; i++) {
            const fixture = fixtures[i];

            const shape = B2.FixtureGetShape(fixture) as number;
            const count = B2.ShapeGetChildCount(shape);
            for (let j = 0; j < count; j++) {
                const aabb = B2.FixtureGetAABB(fixture, j);
                lowerBound.x = aabb.lowerBound.x;
                lowerBound.y = aabb.lowerBound.y;
                upperBound.x = aabb.upperBound.x;
                upperBound.y = aabb.upperBound.y;
                if (B2.ShapeGetType(shape) === 2) { //b2ShapeType.e_polygonShape
                    const skinWidth = B2.ShapeGetRadius(shape);
                    lowerBound.x += skinWidth;
                    lowerBound.y += skinWidth;
                    upperBound.x += skinWidth;
                    upperBound.y += skinWidth;
                }
                if (lowerBound.x < minX) minX = lowerBound.x;
                if (lowerBound.y < minY) minY = lowerBound.y;
                if (upperBound.x > maxX) maxX = upperBound.x;
                if (upperBound.y > maxY) maxY = upperBound.y;
            }
        }

        minX *= PHYSICS_2D_PTM_RATIO;
        minY *= PHYSICS_2D_PTM_RATIO;
        maxX *= PHYSICS_2D_PTM_RATIO;
        maxY *= PHYSICS_2D_PTM_RATIO;

        const r = this._rect;
        r.x = minX;
        r.y = minY;
        r.width = maxX - minX;
        r.height = maxY - minY;

        return r;
    }

    getFixtureIndex (fixture: number): number { //B2.Fixture ptr
        return this._fixtures.indexOf(fixture);
    }

    //relativePositionX/Y : relative Position from shape to rigid body
    _createShapes (scaleX: number, scaleY: number, relativePositionX: number, relativePositionY: number): number[] {
        return [];
    }

    _init (): void {
        if (this._inited) return;

        const comp = this.collider;
        const body = comp.attachedRigidBody ? comp.body : comp.getComponent(RigidBody2D);
        let relativePosition = Vec3.ZERO;
        if (body?.impl?.impl) {
            // Snapshot the listener owner for the lifetime of this fixture. A legacy collider
            // created before its same-node body keeps its original, possibly null, listener.
            this._rigidBody = comp.body;
            this._body = body.impl.impl as B2.Body;
            this._attachedPose ??= AttachedColliderPose.capture(comp);
        } else if (comp.attachedRigidBody) {
            // A missing explicit target never becomes a fixture on the world's static body.
            return;
        } else {
            this._body = (PhysicsSystem2D.instance.physicsWorld as B2PhysicsWorld).groundBodyImpl;
            relativePosition = comp.node.worldPosition;
        }

        const scaleX = this._attachedPose?.scaleX ?? comp.node.worldScale.x;
        const scaleY = this._attachedPose?.scaleY ?? comp.node.worldScale.y;
        const shapes = scaleX === 0 && scaleY === 0 ? [] : this._createShapes(scaleX, scaleY, relativePosition.x, relativePosition.y);

        const filter = getFilter(this);

        for (let i = 0; i < shapes.length; i++) {
            const shape = shapes[i];

            const fixDef = (PhysicsSystem2D.instance.physicsWorld as B2PhysicsWorld).tempB2FixtureDefPtr;
            B2.FixtureDefSetAll(
                fixDef,
                shape,
                0,
                comp.friction,
                comp.restitution,
                comp.density,
                comp.sensor,
                filter.categoryBits,
                filter.maskBits,
                filter.groupIndex,
            );

            const fixture =  B2.BodyCreateFixture(getImplPtr(this._body), fixDef) as number;
            addImplPtrReference(B2ObjectType.Fixture, this, fixture);
            addImplPtrReferenceWASM(B2ObjectType.Fixture, fixture, fixture);

            if (body?.enabledContactListener) {
                (PhysicsSystem2D.instance.physicsWorld as B2PhysicsWorld).registerContactFixture(fixture);
            }

            this._shapes.push(shape);
            this._fixtures.push(fixture);
        }

        this._explicitlyAttached = !!comp.attachedRigidBody;
        this._inited = true;
    }

    destroy (): void {
        if (!this._inited || this._destroying) return;

        this._destroying = true;

        const fixtures = this._fixtures;
        const body = this._body;
        // The target may already have changed or been cleared when the old fixture is removed.
        const rebinding = this._explicitlyAttached || !!this.collider.attachedRigidBody;

        try {
            for (let i = fixtures.length - 1; i >= 0; i--) {
                const fixture = fixtures[i];

                // Only explicit attachments need END_CONTACT before unregistering the old owner.
                if (rebinding && body) B2.BodyDestroyFixture(getImplPtr(body), fixture);
                removeImplPtrReference(B2ObjectType.Fixture, fixture);
                removeImplPtrReferenceWASM(B2ObjectType.Fixture, fixture);
                (PhysicsSystem2D.instance.physicsWorld as B2PhysicsWorld).unregisterContactFixture(fixture);
                if (!rebinding && body) B2.BodyDestroyFixture(getImplPtr(body), fixture);
            }
        } finally {
            this._destroying = false;
        }

        this._body = null;
        this._rigidBody = null;

        // Each fixture owns a clone. The source shapes still belong to this wrapper.
        const deleteShape = this.collider.TYPE === ECollider2DType.CIRCLE ? B2.CircleShapeDelete : B2.PolygonShapeDelete;
        for (const shape of this._shapes) deleteShape(shape);
        this._fixtures.length = 0;
        this._shapes.length = 0;
        this._inited = false;
    }
}
