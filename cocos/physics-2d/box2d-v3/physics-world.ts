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

import { Canvas } from '../../2d/framework';
import type { Graphics } from '../../2d/components/graphics';
import { CCObjectFlags, isValid, Rect, Vec2, Vec3 } from '../../core';
import type { IVec2Like } from '../../core';
import { director } from '../../game';
import { find, Layers, Node } from '../../scene-graph';
import { Contact2DType, EPhysics2DDrawFlags, ERaycast2DType, Joint2D, PHYSICS_2D_PTM_RATIO, PhysicsSystem2D } from '../framework';
import type { Collider2D, IPhysics2DHitEvent, RaycastResult2D, RigidBody2D, ShapeCastGeometry2D } from '../framework';
import type { IPhysics2DWorldManifold } from '../spec/i-physics-contact';
import type { IPhysicsWorld } from '../spec/i-physics-world';
import { getBox2D3Api, WorldProperty } from './api';
import { Box2D3Contact } from './contact';
import type { Box2D3ContactMaterial } from './contact';
import type { Box2D3Joint } from './joints';
import type { Box2D3RigidBody } from './rigid-body';
import type { Box2D3Shape } from './shapes';

const PTM = PHYSICS_2D_PTM_RATIO;
const ALL_GROUPS = 0xffffffff;
const SCRATCH_WORDS = 16;

interface ContactPair extends Box2D3ContactMaterial {
    shapeA: number;
    shapeB: number;
    colliderA: Collider2D;
    colliderB: Collider2D;
    bodyA: RigidBody2D | null;
    bodyB: RigidBody2D | null;
}

interface ContactEvent {
    pair: ContactPair;
    touching: boolean;
    manifold: IPhysics2DWorldManifold;
}

interface ContactBegin {
    shapeA: number;
    shapeB: number;
    eventIndex: number;
}

interface HitEvent extends IPhysics2DHitEvent {
    shapeA: number;
    shapeB: number;
    colliderA: Collider2D;
    colliderB: Collider2D;
    notifyA: boolean;
    notifyB: boolean;
}

function emptyManifold (): IPhysics2DWorldManifold {
    return { points: [], separations: [], normal: new Vec2() };
}

export class Box2D3World implements IPhysicsWorld {
    readonly supportsSurfaceMaterial = true;
    readonly supportsMotionLocks = true;
    readonly api = getBox2D3Api();
    readonly bodies = new Set<Box2D3RigidBody>();
    readonly staticShapes = new Set<Box2D3Shape>();
    readonly scratch: number;
    readonly supportsJointBreakEvents = true;

    private _worldId: number;
    private _groundBody = 0;
    private _subSteps = 4;
    private _flags = EPhysics2DDrawFlags.None;
    private _debugGraphics: Graphics | null = null;
    private readonly _shapes = new Map<number, Box2D3Shape>();
    private readonly _joints = new Map<number, Box2D3Joint>();
    private readonly _contacts = new Map<string, ContactPair>();
    private readonly _pendingEnds: ContactPair[] = [];
    private _floats!: Float32Array;
    private _uints!: Uint32Array;

    constructor () {
        this._worldId = this.api.b2v3_worldCreate(0, -10, 1);
        if (!this._worldId) {
            throw new Error('Box2D v3 failed to allocate a physics world.');
        }
        this.scratch = this.api.b2v3_alloc(SCRATCH_WORDS * Float32Array.BYTES_PER_ELEMENT);
        if (!this.scratch) {
            this.api.b2v3_worldDestroy(this._worldId);
            throw new Error('Box2D v3 failed to allocate temporary WASM storage.');
        }
        this._refreshViews();
    }

    get impl (): number { return this._worldId; }

    get groundBody (): number {
        if (!this._groundBody) {
            this._groundBody = this.api.b2v3_bodyCreate(this._worldId, 0, 0, 0, 0);
            if (!this._groundBody) throw new Error('Box2D v3 failed to allocate the world ground body.');
        }
        return this._groundBody;
    }

    private _refreshViews (): void {
        const buffer = this.api.memory.buffer;
        if (!this._floats || this._floats.buffer !== buffer) {
            this._floats = new Float32Array(buffer, this.scratch, SCRATCH_WORDS);
            this._uints = new Uint32Array(buffer, this.scratch, SCRATCH_WORDS);
        }
    }

    get floats (): Float32Array {
        this._refreshViews();
        return this._floats;
    }

    get uints (): Uint32Array {
        this._refreshViews();
        return this._uints;
    }

    get debugDrawFlags (): number { return this._flags; }
    set debugDrawFlags (value: number) {
        this._flags = value;
        if (!value) this._debugGraphics?.clear();
    }

    destroy (): void {
        if (!this._worldId) return;
        this._debugGraphics?.node.destroy();
        this._debugGraphics = null;
        this.clearContacts();
        for (const body of this.bodies) body.detach();
        for (const shape of this.staticShapes) shape.detach();
        this.api.b2v3_worldDestroy(this._worldId);
        this.api.b2v3_free(this.scratch);
        this._worldId = 0;
        this._groundBody = 0;
        this.bodies.clear();
        this.staticShapes.clear();
        this._shapes.clear();
        this._joints.clear();
    }

    setGravity (v: IVec2Like): void { this.api.b2v3_worldGravity(this._worldId, v.x, v.y); }
    setAllowSleep (v: boolean): void { this._tune(WorldProperty.AllowSleep, Number(v)); }
    setRestitutionThreshold (speed: number): void { this._tune(WorldProperty.RestitutionThreshold, speed); }
    setHitEventThreshold (speed: number): void { this._tune(WorldProperty.HitEventThreshold, speed); }
    setMaximumLinearSpeed (speed: number): void { this._tune(WorldProperty.MaximumLinearSpeed, speed); }
    setContinuousCollision (v: boolean): void { this._tune(WorldProperty.ContinuousCollision, Number(v)); }
    setWarmStarting (v: boolean): void { this._tune(WorldProperty.WarmStarting, Number(v)); }
    setSolverSubStepCount (count: number): void { this._subSteps = count; }
    setContactTuning (hertz: number, dampingRatio: number, pushSpeed: number): void {
        this.api.b2v3_worldContactTuning(this._worldId, hertz, dampingRatio, pushSpeed);
    }

    private _tune (key: WorldProperty, value: number): void {
        this.api.b2v3_worldTune(this._worldId, key, value);
    }

    step (dt: number): void {
        if (dt <= 0) return;
        for (const body of this.bodies) body.animate(dt);
        this.api.b2v3_worldStep(this._worldId, dt, this._subSteps);
        const events = this._readContactEvents();
        const hits = this._readHitEvents();
        const breaks = this._breakJoints();
        for (const event of events) this._emitContact(event);
        for (const hit of hits) this._emitHit(hit);
        for (const joint of breaks) {
            if (isValid(joint, true) && isValid(joint.node, true)) joint.emit(Joint2D.EventType.BREAK, joint);
            if (isValid(joint, true) && isValid(joint.node, true)) PhysicsSystem2D.instance.emit(Joint2D.EventType.BREAK, joint);
        }
    }

    syncSceneToPhysics (): void {
        for (const body of this.bodies) body.syncSceneToPhysics();
        // A shape can remove and reinsert itself while rebuilding its geometry.
        for (const shape of Array.from(this.staticShapes)) shape.syncSceneToPhysics();
    }

    syncPhysicsToScene (): void {
        for (const body of this.bodies) body.syncPhysicsToScene();
    }

    addShape (id: number, shape: Box2D3Shape): void {
        this._shapes.set(id, shape);
    }

    addJoint (id: number, joint: Box2D3Joint): void {
        this._joints.set(id, joint);
    }

    removeJoint (id: number): void {
        this._joints.delete(id);
    }

    removeShape (id: number): void {
        this._shapes.delete(id);
        for (const [key, pair] of this._contacts) {
            if (pair.shapeA === id || pair.shapeB === id) {
                this._contacts.delete(key);
                this._pendingEnds.push(pair);
            }
        }
    }

    clearContacts (): void {
        this._contacts.clear();
        this._pendingEnds.length = 0;
    }

    private _readContactEvents (): ContactEvent[] {
        const events = this._pendingEnds.map((pair): ContactEvent => ({ pair, touching: false, manifold: emptyManifold() }));
        this._pendingEnds.length = 0;
        // Step overwrites the upstream event buffers. Snapshot the entire tick before invoking user callbacks.
        const eventCount = this.api.b2v3_worldEventCount(this._worldId);
        if (eventCount === 0) return events;

        const begins = new Map<string, ContactBegin>();
        const ends = new Set<string>();
        for (let i = 0; i < eventCount; ++i) {
            this.api.b2v3_worldEvent(this._worldId, i, this.scratch);
            const [kind, shapeA, shapeB] = this.uints;
            const key = shapeA < shapeB ? `${shapeA}:${shapeB}` : `${shapeB}:${shapeA}`;
            if (kind === 0) {
                if (!begins.has(key)) begins.set(key, { shapeA, shapeB, eventIndex: i });
            } else if (kind === 1) {
                ends.add(key);
            }
        }

        for (const [key, { shapeA, shapeB, eventIndex }] of begins) {
            if (this._contacts.has(key)) {
                if (!ends.delete(key)) continue;
                // Box2D presents begins and ends in separate buffers. End the old contact
                // before announcing a replacement between the same fixtures.
                this._endContact(key, events);
            }
            const first = this._shapes.get(shapeA);
            const second = this._shapes.get(shapeB);
            if (!first || !second) continue;
            this.api.b2v3_shapeReadPairMaterial(shapeA, shapeB, this.scratch);
            const [friction, restitution, tangentSpeed] = this.floats;
            const pair = {
                shapeA,
                shapeB,
                colliderA: first.collider,
                colliderB: second.collider,
                bodyA: first.rigidBody,
                bodyB: second.rigidBody,
                friction,
                restitution,
                tangentSpeed,
            };
            this._contacts.set(key, pair);
            events.push({ pair, touching: true, manifold: this._readManifold(eventIndex) });
        }
        for (const key of ends) this._endContact(key, events);
        return events;
    }

    private _endContact (key: string, events: ContactEvent[]): void {
        const pair = this._contacts.get(key);
        if (!pair) return;
        this._contacts.delete(key);
        events.push({ pair, touching: false, manifold: emptyManifold() });
    }

    private _readManifold (eventIndex: number): IPhysics2DWorldManifold {
        const count = this.api.b2v3_worldReadManifold(this._worldId, eventIndex, this.scratch);
        const manifold = emptyManifold();
        if (count) {
            const values = this.floats;
            manifold.normal.set(values[0], values[1]);
            for (let i = 0; i < count; ++i) {
                const offset = 2 + i * 5;
                manifold.points.push(new Vec2(values[offset] * PTM, values[offset + 1] * PTM));
                manifold.separations.push(values[offset + 2] * PTM);
            }
        }
        return manifold;
    }

    private _readHitEvents (): HitEvent[] {
        const hits: HitEvent[] = [];
        const count = this.api.b2v3_worldContactHitCount(this._worldId);
        for (let i = 0; i < count; ++i) {
            if (!this.api.b2v3_worldReadContactHit(this._worldId, i, this.scratch)) continue;
            const [shapeA, shapeB] = this.uints;
            const colliderA = this._shapes.get(shapeA)?.collider;
            const colliderB = this._shapes.get(shapeB)?.collider;
            if (!colliderA || !colliderB || (!colliderA.enableHitEvents && !colliderB.enableHitEvents)) continue;
            const values = this.floats;
            hits.push({
                shapeA,
                shapeB,
                colliderA,
                colliderB,
                notifyA: colliderA.enableHitEvents,
                notifyB: colliderB.enableHitEvents,
                point: new Vec2(values[2] * PTM, values[3] * PTM),
                normal: new Vec2(values[4], values[5]),
                approachSpeed: values[6],
            });
        }
        return hits;
    }

    private _emitHit ({ shapeA, shapeB, colliderA, colliderB, notifyA, notifyB, point, normal, approachSpeed }: HitEvent): void {
        const collidersValid = (): boolean => isValid(colliderA, true) && isValid(colliderB, true)
            && isValid(colliderA.node, true) && isValid(colliderB.node, true)
            && colliderA.enabledInHierarchy && colliderB.enabledInHierarchy
            && this._shapes.get(shapeA)?.isActive === true && this._shapes.get(shapeB)?.isActive === true;
        const type = Contact2DType.HIT;
        if (notifyA && collidersValid()) {
            colliderA.emit(type, colliderA, colliderB, { point: new Vec2(point), normal: new Vec2(normal), approachSpeed });
        }
        if (notifyB && collidersValid()) {
            colliderB.emit(type, colliderB, colliderA, { point: new Vec2(point), normal: new Vec2(-normal.x, -normal.y), approachSpeed });
        }
        if (collidersValid()) PhysicsSystem2D.instance.emit(type, colliderA, colliderB, { point, normal, approachSpeed });
    }

    private _breakJoints (): Joint2D[] {
        // Box2D invalidates its joint event data when joints are destroyed.
        const count = this.api.b2v3_worldJointEventCount(this._worldId);
        const handles: number[] = [];
        for (let i = 0; i < count; ++i) handles.push(this.api.b2v3_worldJointEvent(this._worldId, i));
        const breaks: Joint2D[] = [];
        for (const handle of handles) {
            const broken = this._joints.get(handle)?.breakByThreshold(handle);
            if (broken) breaks.push(broken);
        }
        return breaks;
    }

    private _emitContact ({ pair, touching, manifold }: ContactEvent): void {
        const { colliderA, colliderB, bodyA, bodyB } = pair;
        const hasListenerA = colliderA.isValid && bodyA?.enabledContactListener;
        const hasListenerB = colliderB.isValid && bodyB?.enabledContactListener;
        if (!hasListenerA && !hasListenerB) return;
        const type = touching ? Contact2DType.BEGIN_CONTACT : Contact2DType.END_CONTACT;
        const contact = new Box2D3Contact(colliderA, colliderB, touching, manifold, pair);
        if (hasListenerA) colliderA.emit(type, colliderA, colliderB, contact);
        if (hasListenerB) colliderB.emit(type, colliderB, colliderA, contact);
        PhysicsSystem2D.instance.emit(type, colliderA, colliderB, contact);
    }

    raycast (p1: IVec2Like, p2: IVec2Like, type = ERaycast2DType.Closest, mask = ALL_GROUPS): RaycastResult2D[] {
        if (Vec2.equals(p1, p2)) return [];
        this.api.b2v3_worldRay(this._worldId, p1.x / PTM, p1.y / PTM, (p2.x - p1.x) / PTM, (p2.y - p1.y) / PTM, mask);
        return this._collectCastHits(type);
    }

    shapeCast (
        shape: ShapeCastGeometry2D,
        start: IVec2Like,
        end: IVec2Like,
        type = ERaycast2DType.Closest,
        mask = ALL_GROUPS,
    ): RaycastResult2D[] {
        const x = start.x / PTM;
        const y = start.y / PTM;
        const dx = (end.x - start.x) / PTM;
        const dy = (end.y - start.y) / PTM;
        if (![x, y, dx, dy].every((value) => Number.isFinite(Math.fround(value)))) {
            throw new RangeError('Shape cast points must be finite world positions.');
        }
        if (dx === 0 && dy === 0) return [];

        let radius = 0;
        let angle = 0;
        let vertices: number[];
        switch (shape.type) {
        case 'box': {
            const halfWidth = shape.size.width / (2 * PTM);
            const halfHeight = shape.size.height / (2 * PTM);
            if (![halfWidth, halfHeight].every((value) => value > 0 && Number.isFinite(Math.fround(value)))) {
                throw new RangeError('Shape cast box dimensions must be finite and positive.');
            }
            angle = shape.angle ?? 0;
            vertices = [-halfWidth, -halfHeight, halfWidth, -halfHeight, halfWidth, halfHeight, -halfWidth, halfHeight];
            break;
        }
        case 'capsule': {
            const height = shape.height / PTM;
            if (!(height > 0) || !Number.isFinite(Math.fround(height))) {
                throw new RangeError('Shape cast capsule height must be finite and positive.');
            }
            radius = shape.radius / PTM;
            angle = shape.angle ?? 0;
            const halfCenterline = height / 2 - radius;
            vertices = halfCenterline > 0 ? [0, -halfCenterline, 0, halfCenterline] : [0, 0];
            break;
        }
        case 'circle':
            radius = shape.radius / PTM;
            vertices = [0, 0];
            break;
        default:
            throw new TypeError('Expected circle, box, or capsule shape cast geometry.');
        }
        if (shape.type !== 'box' && (!(radius > 0) || !Number.isFinite(Math.fround(radius)))) {
            throw new RangeError('Shape cast radius must be finite and positive.');
        }
        if (!Number.isFinite(angle)) throw new RangeError('Shape cast angle must be finite.');

        const radians = angle * (Math.PI / 180);
        const sine = Math.sin(radians);
        const cosine = Math.cos(radians);
        const values = this.floats;
        for (let i = 0; i < vertices.length; i += 2) {
            values[i] = cosine * vertices[i] - sine * vertices[i + 1];
            values[i + 1] = sine * vertices[i] + cosine * vertices[i + 1];
        }
        this.api.b2v3_worldShapeCast(this._worldId, this.scratch, vertices.length / 2, radius, x, y, dx, dy, mask);
        return this._collectCastHits(type);
    }

    private _collectCastHits (type: ERaycast2DType): RaycastResult2D[] {
        const results: RaycastResult2D[] = [];
        const count = this.api.b2v3_worldHitCount(this._worldId);
        for (let i = 0; i < count; ++i) {
            this.api.b2v3_worldHit(this._worldId, i, this.scratch);
            const id = this.uints[0];
            const shape = this._shapes.get(id);
            if (!shape) continue;
            const values = this.floats;
            results.push({
                collider: shape.collider,
                fixtureIndex: shape.impl.indexOf(id),
                point: new Vec2(values[1] * PTM, values[2] * PTM),
                normal: new Vec2(values[3], values[4]),
                fraction: values[5],
            });
            if (type === ERaycast2DType.Any) return results;
        }
        if (type === ERaycast2DType.Closest) {
            let closest = results[0];
            for (let i = 1; i < results.length; ++i) {
                if (results[i].fraction < closest.fraction) closest = results[i];
            }
            return closest ? [closest] : [];
        }
        if (type === ERaycast2DType.AllClosest) {
            const closest = new Map<Collider2D, RaycastResult2D>();
            for (const hit of results) {
                const previous = closest.get(hit.collider);
                if (!previous || hit.fraction < previous.fraction) closest.set(hit.collider, hit);
            }
            return Array.from(closest.values());
        }
        return results;
    }

    testPoint (point: Vec2): readonly Collider2D[] {
        const delta = 0.2 / PTM;
        const x = point.x / PTM;
        const y = point.y / PTM;
        this.api.b2v3_worldOverlap(this._worldId, x - delta, y - delta, x + delta, y + delta, ALL_GROUPS);
        return this._collectOverlaps(point);
    }

    testAABB (rect: Rect): readonly Collider2D[] {
        this.api.b2v3_worldOverlap(this._worldId, rect.xMin / PTM, rect.yMin / PTM, rect.xMax / PTM, rect.yMax / PTM, ALL_GROUPS);
        return this._collectOverlaps();
    }

    private _collectOverlaps (point?: Vec2): readonly Collider2D[] {
        const overlaps = new Set<Collider2D>();
        const count = this.api.b2v3_worldHitCount(this._worldId);
        for (let i = 0; i < count; ++i) {
            this.api.b2v3_worldHit(this._worldId, i, this.scratch);
            const id = this.uints[0];
            const shape = this._shapes.get(id);
            if (shape && (!point || this.api.b2v3_shapeTestPoint(id, point.x / PTM, point.y / PTM))) {
                overlaps.add(shape.collider);
            }
        }
        return Array.from(overlaps);
    }

    drawDebug (): void {
        if (!(this._flags & (EPhysics2DDrawFlags.Shape | EPhysics2DDrawFlags.Aabb))) return;
        const graphics = this._getDebugGraphics();
        if (!graphics) return;
        graphics.clear();
        for (const shape of new Set(this._shapes.values())) {
            if (!shape.isActive) continue;
            if (this._flags & EPhysics2DDrawFlags.Shape) shape.drawDebug(graphics);
            if (this._flags & EPhysics2DDrawFlags.Aabb) {
                const rect = shape.worldAABB;
                graphics.rect(rect.x, rect.y, rect.width, rect.height);
            }
        }
        graphics.stroke();
    }

    private _getDebugGraphics (): Graphics | null {
        if (this._debugGraphics?.isValid) return this._debugGraphics;
        const scene = director.getScene();
        if (!scene) return null;
        let canvas = find('Canvas');
        if (!canvas) {
            canvas = new Node('Canvas');
            canvas.addComponent(Canvas);
            canvas.parent = scene;
        }
        const node = new Node('PHYSICS_2D_DEBUG_DRAW');
        node.hideFlags |= CCObjectFlags.DontSave;
        node.parent = canvas;
        node.worldPosition = Vec3.ZERO;
        node.layer = Layers.Enum.UI_2D;
        this._debugGraphics = node.addComponent('cc.Graphics') as Graphics;
        if (this._debugGraphics) this._debugGraphics.lineWidth = 3;
        return this._debugGraphics;
    }
}
