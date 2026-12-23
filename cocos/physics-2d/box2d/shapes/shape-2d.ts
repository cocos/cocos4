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

import { IBaseShape } from '../../spec/i-physics-shape';
import { Collider2D, PhysicsSystem2D, RigidBody2D, PHYSICS_2D_PTM_RATIO } from '../../../../exports/physics-2d-framework';
import { Rect, Vec3 } from '../../../core';
import { b2PhysicsWorld } from '../physics-world';
import { PhysicsGroup } from '../../../physics/framework/physics-enum';
import { AttachedColliderPose } from '../../framework/utils/attached-collider-pose';

const tempFilter = new b2.Filter();
const lowerBound = new b2.Vec2();
const upperBound = new b2.Vec2();

function getFilter (shape: b2Shape2D): b2.Filter {
    const comp = shape.collider;
    if (comp.body) {
        tempFilter.categoryBits = comp.group === PhysicsGroup.DEFAULT ? comp.body.group : comp.group;
    } else {
        tempFilter.categoryBits = comp.group;
    }
    tempFilter.maskBits = PhysicsSystem2D.instance.collisionMatrix[tempFilter.categoryBits];
    return tempFilter;
}

/** @mangle */
export class b2Shape2D implements IBaseShape {
    protected _shapes: b2.Shape[] = [];
    protected _fixtures: b2.Fixture[] = [];

    protected _collider: Collider2D | null = null;
    protected _body: b2.Body | null = null;
    protected _attachedPose: AttachedColliderPose | null = null;

    private _inited = false;
    private _destroying = false;
    private _explicitlyAttached = false;
    private _rigidBody: RigidBody2D | null = null;

    private _rect = new Rect();

    get impl (): b2.Shape[] {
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
        this._prepareAttachmentQueries();
    }

    private _attachmentWorld?: b2PhysicsWorld;

    private _prepareAttachmentQueries (): void {
        if (this.collider.attachedRigidBody) {
            if (!this._attachmentWorld) {
                this._attachmentWorld = PhysicsSystem2D.instance.physicsWorld as b2PhysicsWorld;
                ++this._attachmentWorld._attachedColliderCount;
            }
        } else {
            this._releaseAttachment();
        }
    }

    private _releaseAttachment (): void {
        if (this._attachmentWorld) {
            --this._attachmentWorld._attachedColliderCount;
            this._attachmentWorld = undefined;
        }
    }

    onDestroy (): void {
        this._releaseAttachment();
    }

    onLoad (): void {
    }

    onEnable (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this._init, !!this.collider.attachedRigidBody);
    }

    onDisable (): void {
        PhysicsSystem2D.instance._callAfterStep(this, this._destroy, this._explicitlyAttached);
    }

    start (): void {

    }

    onGroupChanged (): void {
        const filter = getFilter(this);
        this._fixtures.forEach((f): void => {
            f.SetFilterData(filter);
        });
    }

    apply (): void {
        this._prepareAttachmentQueries();
        this._attachedPose = this.collider.attachedRigidBody ? AttachedColliderPose.capture(this.collider) : null;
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
        this._destroy();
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

            const count = fixture.GetShape().GetChildCount();
            for (let j = 0; j < count; j++) {
                lowerBound.Copy(fixture.GetAABB(j).lowerBound);
                upperBound.Copy(fixture.GetAABB(j).upperBound);
                if (fixture.GetShape().m_type === 2) { //b2ShapeType.e_polygonShape
                    const skinWidth = fixture.GetShape().m_radius;
                    lowerBound.SelfAddXY(skinWidth, skinWidth);
                    upperBound.SelfSubXY(skinWidth, skinWidth);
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

    getFixtureIndex (fixture: b2.Fixture): number {
        return this._fixtures.indexOf(fixture);
    }

    //relativePositionX/Y : relative Position from shape to rigid body
    _createShapes (scaleX: number, scaleY: number, relativePositionX: number, relativePositionY: number): b2.Shape[] {
        return [];
    }

    _init (): void {
        if (this._inited) return;

        const comp = this.collider;
        const body = comp.attachedRigidBody ? comp.body : comp.getComponent(RigidBody2D);
        let relativePosition = Vec3.ZERO;
        // Listener ownership survives a rebind and may differ from the physical body.
        // Legacy colliders retain their initial lookup even when moved to the ground body.
        this._rigidBody = comp.body;
        if (body?.impl?.impl) {
            this._body = body.impl.impl as b2.Body;
            if (comp.attachedRigidBody) this._attachedPose ??= AttachedColliderPose.capture(comp);
        } else if (comp.attachedRigidBody) {
            // A missing explicit target never becomes a fixture on the world's static body.
            return;
        } else {
            this._body = (PhysicsSystem2D.instance.physicsWorld as b2PhysicsWorld).groundBodyImpl;
            relativePosition = comp.node.worldPosition;
        }

        const scale = comp.node.worldScale;
        const scaleX = this._attachedPose?.scaleX ?? scale.x;
        const scaleY = this._attachedPose?.scaleY ?? scale.y;
        const shapes = scaleX === 0 && scaleY === 0 ? [] : this._createShapes(scaleX, scaleY, relativePosition.x, relativePosition.y);

        const filter = getFilter(this);

        for (let i = 0; i < shapes.length; i++) {
            const shape = shapes[i];

            const fixDef: b2.IFixtureDef = {
                density: comp.density,
                isSensor: comp.sensor,
                friction: comp.friction,
                restitution: comp.restitution,
                shape,

                filter,
            };

            const fixture = this._body.CreateFixture(fixDef);
            fixture.m_userData = this;

            if (body?.enabledContactListener) {
                (PhysicsSystem2D.instance.physicsWorld as b2PhysicsWorld).registerContactFixture(fixture);
            }

            this._shapes.push(shape);
            this._fixtures.push(fixture);
        }

        this._explicitlyAttached = !!comp.attachedRigidBody;
        this._inited = true;
    }

    _destroy (): void {
        if (!this._inited || this._destroying) return;

        this._destroying = this._explicitlyAttached || !!this.collider.attachedRigidBody;

        const fixtures = this._fixtures;
        const body = this._body;

        try {
            for (let i = fixtures.length - 1; i >= 0; i--) {
                const fixture = fixtures[i];
                fixture.m_userData = null;

                (PhysicsSystem2D.instance.physicsWorld as b2PhysicsWorld).unregisterContactFixture(fixture);

                if (body) {
                    body.DestroyFixture(fixture);
                }
            }
        } finally {
            this._destroying = false;
        }

        this._body = null;
        this._rigidBody = null;

        this._fixtures.length = 0;
        this._shapes.length = 0;
        this._inited = false;
    }
}
