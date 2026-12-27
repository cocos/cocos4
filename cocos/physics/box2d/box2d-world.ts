import { error, geometry, IQuatLike, IVec3Like, Quat, RecyclePool, settings, Vec3 } from '../../core';
import { Collider, EPhysicsDrawFlags, IContactEquation, PhysicsMaterial, PhysicsRayResult, PhysicsSystem } from '../framework';
import { IPhysicsWorld, IRaycastOptions } from '../spec/i-physics-world';
import { Node } from '../../scene-graph';
import { BodyId, ContactManifold, ContactPair, ShapeId, WorldId, idKey } from './box2d-types';
import type { WasmBox2D3 } from './box2d-wasm';
import { SweepFootprint } from './box2d-query';
import { getBox2D3, waitForBox2D3 } from './box2d-loader';
import type { Box2DRigidBody } from './box2d-rigid-body';
import { Box2DSharedBody, FULL_DAMPING_COEFFICIENT } from './box2d-shared-body';
import type { Box2DShape } from './box2d-shape';

// Integrate damping over the same fixed number of substeps as the solver.
const SOLVER_SUB_STEPS = 4;

const _hitPoint = new Vec3();
const _hitNormal = new Vec3();

const _contactVec = new Vec3();
const _contactRotation = new Quat();

class Box2DContact implements IContactEquation {
    readonly pointA = new Vec3();
    readonly pointB = new Vec3();
    readonly normal = new Vec3();
    nodeA: Node | null = null;
    nodeB: Node | null = null;
    isBodyA = true;
    readonly impl = null;

    getLocalPointOnA (out: IVec3Like): void {
        this.localPoint(out, this.nodeA!, this.pointA);
    }

    getLocalPointOnB (out: IVec3Like): void {
        this.localPoint(out, this.nodeB!, this.pointB);
    }

    private localPoint (out: IVec3Like, node: Node, point: Vec3): void {
        // Shape coordinates already include the scale.
        Vec3.subtract(_contactVec, point, node.worldPosition);
        Quat.conjugate(_contactRotation, node.worldRotation);
        Vec3.transformQuat(out, _contactVec, _contactRotation);
    }

    getWorldPointOnA (out: IVec3Like): void { Vec3.copy(out, this.pointA); }
    getWorldPointOnB (out: IVec3Like): void { Vec3.copy(out, this.pointB); }

    getLocalNormalOnA (out: IVec3Like): void {
        this.getWorldNormalOnA(_contactVec);
        Quat.conjugate(_contactRotation, this.nodeA!.worldRotation);
        Vec3.transformQuat(out, _contactVec, _contactRotation);
    }

    getLocalNormalOnB (out: IVec3Like): void {
        this.getWorldNormalOnB(_contactVec);
        Quat.conjugate(_contactRotation, this.nodeB!.worldRotation);
        Vec3.transformQuat(out, _contactVec, _contactRotation);
    }

    // Box2D points A to B. Cocos reports the normal toward the event recipient.
    getWorldNormalOnA (out: IVec3Like): void {
        Vec3.multiplyScalar(out, this.normal, this.isBodyA ? -1 : 1);
    }

    getWorldNormalOnB (out: IVec3Like): void { Vec3.multiplyScalar(out, this.normal, -1); }
}

function contactPairKey (pair: ContactPair): string {
    const a = idKey(pair.shapeA);
    const b = idKey(pair.shapeB);
    return a < b ? `${a}:${b}` : `${b}:${a}`;
}

interface EventData {
    type: string;
    selfCollider: Collider | null;
    otherCollider: Collider | null;
    impl: null;
}

export class Box2DWorld implements IPhysicsWorld {
    impl: WasmBox2D3 | null = null;
    debugDrawFlags = EPhysicsDrawFlags.NONE;
    debugDrawConstraintSize = 0;

    worldId: WorldId | null = null;
    private _allowSleep = true;
    private _gravityX = 0;
    private _gravityZ = 0;
    private _destroyed = false;
    private readonly _bodies: Box2DSharedBody[] = [];
    private readonly _bodySlot: Array<Box2DSharedBody | undefined> = [];
    private readonly _shapes: Array<Box2DShape | undefined> = [];
    // Box2D reports exits on the next step. Keep the removed collider for the surviving listener.
    private _retired: Map<string, Collider> | null = null;
    private _exiting: Map<string, Collider> | null = null;
    private _needEvents = false;
    private _resyncAfterEvents = false;
    private readonly _stayContacts = new Map<string, ContactPair>();
    private readonly _stayTriggers = new Map<string, ContactPair>();
    private readonly _collisionEvent: EventData & { contacts: Box2DContact[] } = {
        type: 'onCollisionEnter', selfCollider: null, otherCollider: null, contacts: [], impl: null,
    };
    private readonly _triggerEvent: EventData = {
        type: 'onTriggerEnter', selfCollider: null, otherCollider: null, impl: null,
    };
    private readonly _contactPool: Box2DContact[] = [];
    private readonly _manifold: ContactManifold = { normalX: 0, normalY: 0, points: [] };
    private readonly _flush: Array<() => void> = [];
    private _lastParent: Node | null = null;
    private _lastParentIdentity = false;
    private _syncing = false;
    dampingStep = (PhysicsSystem.instance?.fixedTimeStep || 1 / 60) / SOLVER_SUB_STEPS;
    private readonly _dampedBodies = new Set<Box2DSharedBody>();
    private readonly _kinematicBodies = new Set<Box2DSharedBody>();
    nodeDriveAsVelocity = settings.querySettings('physics', 'nodeDriveAsVelocity') !== false;
    private readonly _drivenBodies: Box2DSharedBody[] = [];
    private readonly _suspendedDamping: BodyId[] = [];
    private _publishingPoses = false;
    private _overriddenPoses: Set<Box2DSharedBody> | null = null;
    private readonly _matrix = new Int32Array(32);

    constructor () {
        const api = getBox2D3();
        if (api) {
            this._initialize(api);
        } else {
            // A runtime switch may select this backend after subsystem initialization.
            waitForBox2D3().then((loaded) => this._initialize(loaded)).catch((err) => { error(err); });
        }
    }

    private _initialize (api: WasmBox2D3): void {
        if (this._destroyed) return;
        this.impl = api.fork();
        this.worldId = this.impl.createWorld(this._gravityX, this._gravityZ, this._allowSleep);
        for (const fn of this._flush) {
            if (this._destroyed) break;
            fn();
        }
        this._flush.length = 0;
    }

    whenReady (fn: () => void): void {
        if (this._destroyed) return;
        if (this.impl && this.worldId) fn();
        else this._flush.push(fn);
    }

    getSharedBody (node: Node, wrappedBody?: Box2DRigidBody): Box2DSharedBody {
        return Box2DSharedBody.getSharedBody(node, this, wrappedBody);
    }

    addSharedBody (body: Box2DSharedBody): void {
        if (body.worldIndex < 0) body.worldIndex = this._bodies.push(body) - 1;
        if (body.bodyId) this._bodySlot[body.bodyId.index1] = body;
    }

    removeSharedBody (body: Box2DSharedBody): void {
        const i = body.worldIndex;
        if (i < 0 || this._bodies[i] !== body) return;
        const last = this._bodies.pop()!;
        if (last !== body) {
            this._bodies[i] = last;
            last.worldIndex = i;
        }
        body.worldIndex = -1;
        if (body.bodyId) this._bodySlot[body.bodyId.index1] = undefined;
        this._dampedBodies.delete(body);
        this._kinematicBodies.delete(body);
    }

    trackKinematic (body: Box2DSharedBody, enabled: boolean): void {
        if (enabled) this._kinematicBodies.add(body);
        else this._kinematicBodies.delete(body);
    }

    enqueueDrive (body: Box2DSharedBody): void {
        this._drivenBodies.push(body);
    }

    // A transform listener can teleport another body before its pose is published.
    overridePendingPose (body: Box2DSharedBody): boolean {
        if (!this._publishingPoses) return false;
        if (!this._overriddenPoses) this._overriddenPoses = new Set();
        this._overriddenPoses.add(body);
        return true;
    }

    trackDamping (body: Box2DSharedBody, enabled: boolean): void {
        if (enabled) this._dampedBodies.add(body);
        else this._dampedBodies.delete(body);
    }

    registerShape (shape: Box2DShape, id: ShapeId): void {
        this._shapes[id.index1] = shape;
    }

    unregisterShape (id: ShapeId): void {
        const shape = this.shapeFromId(id);
        if (shape && this._needEvents) {
            const retired = this._retired || (this._retired = new Map<string, Collider>());
            retired.set(idKey(id), shape.collider);
        }
        this._shapes[id.index1] = undefined;
    }

    enableEvents (): void {
        this._needEvents = true;
    }

    // Check the common parent of adjacent nodes only once per synchronization pass.
    isLocalWrite (node: Node): boolean {
        const par = node.parent;
        if (!par) return true;
        if (par === this._lastParent) return this._lastParentIdentity;
        const wp = par.worldPosition;
        const ws = par.worldScale;
        const wr = par.worldRotation;
        const ok = wp.x === 0 && wp.y === 0 && wp.z === 0
            && ws.x === 1 && ws.y === 1 && ws.z === 1
            && wr.x === 0 && wr.y === 0 && wr.z === 0 && wr.w === 1;
        if (this._syncing) this._lastParent = par;
        this._lastParentIdentity = ok;
        return ok;
    }

    shapeFromId (id: ShapeId): Box2DShape | null {
        const shape = this._shapes[id.index1];
        const live = shape?.impl;
        return shape && live && id.revision === live.revision ? shape : null;
    }

    setGravity (v: IVec3Like): void {
        this._gravityX = v.x;
        this._gravityZ = v.z;
        if (this.worldId) this.impl?.setGravity(this.worldId, this._gravityX, this._gravityZ);
    }

    setAllowSleep (v: boolean): void {
        this._allowSleep = v;
        if (this.impl && this.worldId) this.impl.enableSleeping(this.worldId, v);
    }

    setDefaultMaterial (v: PhysicsMaterial): void {
        const api = this.impl;
        if (!api) return;
        for (let i = 0, n = this._bodies.length; i < n; i++) {
            const shapes = this._bodies[i].shapes;
            for (const shape of shapes) if (!shape.collider.sharedMaterial) shape.refreshSurface(v);
        }
    }

    step (fixedTimeStep: number): void {
        const api = this.impl;
        if (!api || !this.worldId || !(fixedTimeStep > 0)) return;
        const h = fixedTimeStep / SOLVER_SUB_STEPS;

        if (h !== this.dampingStep) {
            this.dampingStep = h;
            for (const body of this._dampedBodies) body.refreshDamping();
        }
        const kinematic = this._kinematicBodies;
        if (kinematic.size) for (const body of kinematic) body.beginKinematic(fixedTimeStep);
        const driven = this._drivenBodies;
        const count = driven.length;
        const suspended = this._suspendedDamping;
        let moveCount: number;
        try {
            let driveCount = 0;
            if (count) {
                api.reserveDrives(this.worldId, count);
                // A target can be cancelled or destroyed between sync and step.
                for (let i = 0; i < count; i++) driveCount = driven[i].beginDrive(fixedTimeStep, driveCount, suspended);
            }
            moveCount = api.step(this.worldId, fixedTimeStep, SOLVER_SUB_STEPS, driveCount);
        } finally {
            // Pose listeners can change damping or destroy a body. Restore before publishing.
            for (let i = 0; i < suspended.length; i++) api.bodySetLinearDamping(suspended[i], FULL_DAMPING_COEFFICIENT);
            suspended.length = 0;
        }
        if (kinematic.size) for (const body of kinematic) body.finishKinematic();
        this._publishingPoses = true;
        try {
            api.forEachPose(moveCount, this._applyPose);
        } finally {
            this._publishingPoses = false;
            this._overriddenPoses = null;
        }
        if (count && !this._destroyed) {
            for (let i = 0; i < count; i++) {
                driven[i].finishDrive();
                if (this._destroyed) return;
            }
            // Keep targets queued by transform listeners for the next step.
            if (driven.length > count) driven.copyWithin(0, count);
            driven.length -= count;
        }
    }

    syncSceneToPhysics (): void {
        if (!this.impl || !this.worldId) return;
        this._lastParent = null;
        this._syncCollisionMatrix();
        const list = this._bodies;
        this._syncing = true;
        try {
            for (let i = list.length - 1; i >= 0; i--) list[i].syncSceneToPhysics();
        } finally {
            this._syncing = false;
            this._lastParent = null;
        }
    }

    private _syncCollisionMatrix (): void {
        const cm = PhysicsSystem.instance.collisionMatrix;
        let changed = false;
        for (let i = 0; i < 32; i++) {
            const row = cm[1 << i] | 0;
            if (this._matrix[i] === row) continue;
            changed = true;
            this._matrix[i] = row;
        }
        if (changed) for (const b of this._bodies) b.refreshMatrix();
    }

    syncAfterEvents (): void {
        if (!this._resyncAfterEvents) return;
        this._resyncAfterEvents = false;
        this.syncSceneToPhysics();
    }

    emitEvents (): void {
        if (!this._needEvents || !this.impl || !this.worldId) return;
        const sensors = this.impl.readEvents(this.worldId, true);
        const contacts = this.impl.readEvents(this.worldId, false);
        this._exiting = this._retired;
        this._retired = null;
        try {
            this._emitPairs(contacts.begin, contacts.end, this._stayContacts, false);
            if (!this._destroyed) this._emitPairs(sensors.begin, sensors.end, this._stayTriggers, true);
        } finally {
            this._exiting = null;
        }
    }

    // A rebuilt contact can start and end in one step. Preserve the pair with the new contact ID.
    private _emitPairs (begin: ContactPair[], end: ContactPair[], active: Map<string, ContactPair>, trigger: boolean): void {
        if (!begin.length && !end.length && !active.size) return;
        const ended = end.length ? new Set<string>() : null;
        for (const pair of end) {
            const key = contactPairKey(pair);
            ended!.add(key);
            active.delete(key);
        }
        for (const [key, pair] of active) {
            if (!this._dispatchPair(trigger, 'Stay', pair)) active.delete(key);
            if (this._destroyed) return;
        }
        const seen = trigger && begin.length > 1 ? new Set<string>() : null;
        for (const pair of begin) {
            // Most collision listeners only need Enter. Avoid allocating a key for those pairs.
            const key = seen || ended ? contactPairKey(pair) : undefined;
            if (seen && key !== undefined) {
                if (seen.has(key)) continue;
                seen.add(key);
            }
            const continuous = key !== undefined && ended?.delete(key);
            const stay = this._dispatchPair(trigger, continuous ? 'Stay' : 'Enter', pair);
            if (this._destroyed) return;
            if (stay && (trigger || pair.contactId)) active.set(key ?? contactPairKey(pair), pair);
        }
        for (const pair of end) {
            const key = contactPairKey(pair);
            if (!ended!.delete(key)) continue;
            if (this._exiting) this._dispatchExit(trigger, pair);
            else this._dispatchPair(trigger, 'Exit', pair);
            if (this._destroyed) return;
        }
    }

    private _dispatchExit (trigger: boolean, pair: ContactPair): void {
        const a = this.shapeFromId(pair.shapeA);
        const b = this.shapeFromId(pair.shapeB);
        if (a && b) {
            this._dispatchPair(trigger, 'Exit', pair);
            return;
        }
        const live = a || b;
        const other = this._exiting?.get(idKey(a ? pair.shapeB : pair.shapeA));
        if (!live || !other) return;
        const event = trigger ? this._triggerEvent : this._collisionEvent;
        const type = trigger ? 'onTriggerExit' : 'onCollisionExit';
        this._resyncAfterEvents = true;
        event.type = type;
        event.selfCollider = live.collider;
        event.otherCollider = other;
        try {
            live.collider.emit(type, event);
        } finally {
            event.selfCollider = event.otherCollider = null;
        }
    }

    private _dispatchPair (trigger: boolean, phase: string, pair: ContactPair): boolean {
        if (!trigger) return this._dispatchCollision(`onCollision${phase}`, pair);
        const a = this.shapeFromId(pair.shapeA);
        const b = this.shapeFromId(pair.shapeB);
        if (!a || !b) return false;
        const type = `onTrigger${phase}`;
        const stay = a.collider.hasEventListener('onTriggerStay') || b.collider.hasEventListener('onTriggerStay');
        if (phase === 'Stay' && !stay) return false;
        if (!a.collider.hasEventListener(type) && !b.collider.hasEventListener(type)) return stay;
        this._resyncAfterEvents = true;
        this._triggerEvent.type = type;
        this._triggerEvent.selfCollider = a.collider;
        this._triggerEvent.otherCollider = b.collider;
        try {
            a.collider.emit(type, this._triggerEvent);
            if (!this.shapeFromId(pair.shapeA) || !this.shapeFromId(pair.shapeB)) return false;
            this._triggerEvent.selfCollider = b.collider;
            this._triggerEvent.otherCollider = a.collider;
            b.collider.emit(type, this._triggerEvent);
        } finally {
            this._triggerEvent.selfCollider = this._triggerEvent.otherCollider = null;
        }
        // A listener can subscribe to Stay while handling Enter.
        return stay || (phase === 'Enter' && (a.collider.hasEventListener('onTriggerStay')
            || b.collider.hasEventListener('onTriggerStay')));
    }

    private readonly _sweep = new SweepFootprint();

    raycast (worldRay: geometry.Ray, options: IRaycastOptions, pool: RecyclePool<PhysicsRayResult>, results: PhysicsRayResult[]): boolean {
        return this._cast(worldRay, options, null, null, pool, results);
    }

    raycastClosest (worldRay: geometry.Ray, options: IRaycastOptions, out: PhysicsRayResult): boolean {
        return this._cast(worldRay, options, null, out);
    }

    sweepBox (
        worldRay: geometry.Ray,
        halfExtent: IVec3Like,
        orientation: IQuatLike,
        options: IRaycastOptions,
        pool: RecyclePool<PhysicsRayResult>,
        results: PhysicsRayResult[],
    ): boolean {
        return this._cast(worldRay, options, this._sweep.box(halfExtent, orientation), null, pool, results);
    }

    sweepBoxClosest (
        worldRay: geometry.Ray,
        halfExtent: IVec3Like,
        orientation: IQuatLike,
        options: IRaycastOptions,
        out: PhysicsRayResult,
    ): boolean {
        return this._cast(worldRay, options, this._sweep.box(halfExtent, orientation), out);
    }

    sweepSphere (
        worldRay: geometry.Ray,
        radius: number,
        options: IRaycastOptions,
        pool: RecyclePool<PhysicsRayResult>,
        results: PhysicsRayResult[],
    ): boolean {
        return this._cast(worldRay, options, this._sweep.sphere(radius), null, pool, results);
    }

    sweepSphereClosest (worldRay: geometry.Ray, radius: number, options: IRaycastOptions, out: PhysicsRayResult): boolean {
        return this._cast(worldRay, options, this._sweep.sphere(radius), out);
    }

    sweepCapsule (
        worldRay: geometry.Ray,
        radius: number,
        height: number,
        orientation: IQuatLike,
        options: IRaycastOptions,
        pool: RecyclePool<PhysicsRayResult>,
        results: PhysicsRayResult[],
    ): boolean {
        return this._cast(worldRay, options, this._sweep.capsule(radius, height, orientation), null, pool, results);
    }

    sweepCapsuleClosest (
        worldRay: geometry.Ray,
        radius: number,
        height: number,
        orientation: IQuatLike,
        options: IRaycastOptions,
        out: PhysicsRayResult,
    ): boolean {
        return this._cast(worldRay, options, this._sweep.capsule(radius, height, orientation), out);
    }

    destroy (): void {
        this._destroyed = true;
        this._flush.length = 0;
        this._dampedBodies.clear();
        this._kinematicBodies.clear();
        this._drivenBodies.length = 0;
        this._lastParent = null;
        this._bodies.length = 0;
        this._bodySlot.length = 0;
        this._shapes.length = 0;
        this._retired = this._exiting = null;
        this._stayContacts.clear();
        this._stayTriggers.clear();
        this._contactPool.length = 0;
        this._needEvents = false;
        if (this.worldId) this.impl?.destroyWorld(this.worldId);
        this.impl = null;
        this.worldId = null;
    }

    private readonly _applyPose = (index: number, revision: number, x: number, z: number, c: number, s: number): void => {
        const body = this._bodySlot[index];
        if (body?.bodyId?.revision === revision && !this._overriddenPoses?.has(body)) body.syncPhysicsPose(x, z, c, s);
    };

    private _cast (
        worldRay: geometry.Ray,
        options: IRaycastOptions,
        proxy: SweepFootprint | null,
        out: PhysicsRayResult | null,
        pool?: RecyclePool<PhysicsRayResult>,
        results?: PhysicsRayResult[],
    ): boolean {
        const api = this.impl;
        const world = this.worldId;
        if (!api || !world) return false;
        const { o, d } = worldRay;

        const { maxDistance, mask, queryTrigger } = options;
        if (!(maxDistance > 0) || !Number.isFinite(Math.fround(maxDistance)) || (d.x === 0 && d.z === 0)) return false;
        // Normalize in 3D before projecting the displacement onto the simulation plane.
        const scale = maxDistance / Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z);
        if (!(scale > 0) || !Number.isFinite(scale)) return false;
        const hits = api.castAll(world, o.x, o.z, d.x * scale, d.z * scale, mask, queryTrigger, proxy, out !== null);
        let found = false;
        for (const hit of hits) {
            const shape = this.shapeFromId(hit.shape);
            if (!shape) continue;
            _hitPoint.set(hit.pointX, o.y + d.y * scale * hit.fraction, hit.pointY);
            _hitNormal.set(hit.normalX, 0, hit.normalY);
            const result = out || pool!.add();
            // Measure the distance to the surface, including for shape casts.
            const fraction = out ? hit.fraction : 1;
            result._assign(_hitPoint, Vec3.distance(o, _hitPoint), shape.collider, _hitNormal, fraction);
            // PhysicsRayResult._assign skips zero fractions. Reset the pooled result for initial overlaps.
            if (fraction === 0) (result as unknown as { _closestHitFraction: number })._closestHitFraction = 0;
            if (out) return true;
            results!.push(result);
            found = true;
        }
        return found;
    }

    private _dispatchCollision (type: string, pair: ContactPair): boolean {
        const a = this.shapeFromId(pair.shapeA);
        const b = this.shapeFromId(pair.shapeB);
        if (!a || !b) return false;
        const listenA = a.collider.hasEventListener(type);
        const listenB = b.collider.hasEventListener(type);
        const stay = type === 'onCollisionStay' ? listenA || listenB
            : a.collider.hasEventListener('onCollisionStay') || b.collider.hasEventListener('onCollisionStay');
        if (!listenA && !listenB) return stay;
        if (type === 'onCollisionStay') {
            const bodyA = a.attachedRigidBody;
            const bodyB = b.attachedRigidBody;
            if ((bodyA || bodyB) && (!bodyA || bodyA.isSleeping) && (!bodyB || bodyB.isSleeping)) return true;
        }

        const manifold = pair.contactId && this.impl!.getContactManifold(pair.contactId, this._manifold);
        if (type === 'onCollisionStay' && !manifold) return false;
        this._resyncAfterEvents = true;
        const contacts = this._collisionEvent.contacts;
        if (manifold) {
            for (let i = 0; i < manifold.points.length; i++) {
                const point = manifold.points[i];
                const contact = this._contactPool[i] ?? (this._contactPool[i] = new Box2DContact());
                contact.nodeA = a.collider.node;
                contact.nodeB = b.collider.node;
                contact.pointA.set(point.ax, contact.nodeA.worldPosition.y, point.ay);
                contact.pointB.set(point.bx, contact.nodeB.worldPosition.y, point.by);
                contact.normal.set(manifold.normalX, 0, manifold.normalY);
                contact.isBodyA = true;
                contacts.push(contact);
            }
        }

        try {
            this._collisionEvent.type = type;
            if (listenA) {
                this._collisionEvent.selfCollider = a.collider;
                this._collisionEvent.otherCollider = b.collider;
                a.collider.emit(type, this._collisionEvent);
            }
            if (listenB && this.shapeFromId(pair.shapeA) && this.shapeFromId(pair.shapeB)) {
                for (const contact of contacts) contact.isBodyA = false;
                this._collisionEvent.selfCollider = b.collider;
                this._collisionEvent.otherCollider = a.collider;
                b.collider.emit(type, this._collisionEvent);
            }
        } finally {
            for (const contact of contacts) contact.nodeA = contact.nodeB = null;
            contacts.length = 0;
            this._collisionEvent.selfCollider = this._collisionEvent.otherCollider = null;
        }
        return stay || (type === 'onCollisionEnter' && (a.collider.hasEventListener('onCollisionStay')
            || b.collider.hasEventListener('onCollisionStay')));
    }
}
