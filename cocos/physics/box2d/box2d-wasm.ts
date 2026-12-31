import { getError, IVec3Like } from '../../core';
import type {
    B2BodyType, BodyCreateOpts, BodyId, ContactId, ContactManifold, ContactPair,
    RayHit, ShapeCreateOpts, ShapeId, SweepProxy, WorldId,
} from './box2d-types';

export type Box2DFactory = (imports: WebAssembly.Imports) => Box2DExports;
export type LoadBinary = () => Promise<{ default: string | Box2DFactory }>;

// ABI in scripts/box2d/bindings.cpp. The module never exposes internal
// Box2D structs or borrowed pointers to body or contact event arrays.
export interface Box2DExports extends WebAssembly.Exports {
    readonly memory: WebAssembly.Memory;
    _initialize (): void;
    scratch (): number;
    createWorld (x: number, z: number, sleep: boolean): WorldId;
    destroyWorld (world: WorldId): void;
    setGravity (world: WorldId, x: number, z: number): void;
    enableSleeping (world: WorldId, enabled: boolean): void;
    reserveDrives (world: WorldId, count: number): number;
    step (world: WorldId, dt: number, substeps: number, driveCount: number): number;
    createBody (
        world: WorldId, type: B2BodyType, x: number, z: number, c: number, s: number,
        linear: number, angular: number, gravity: number, bullet: boolean, sleep: boolean,
        lockX: boolean, lockZ: boolean, fixed: boolean,
    ): void;
    destroyBody (index: number, revision: number): void;
    setTransform (i: number, r: number, x: number, z: number, c: number, s: number): void;
    getLinearVelocity (i: number, r: number): void;
    setLinearVelocity (i: number, r: number, x: number, z: number): void;
    setAngularVelocity (i: number, r: number, v: number): void;
    getAngularVelocity (i: number, r: number): number;
    setMotionLocks (i: number, r: number, x: boolean, z: boolean, yaw: boolean): void;
    enableBody (i: number, r: number, enabled: boolean): void;
    setBodyType (i: number, r: number, type: B2BodyType): void;
    setMass (i: number, r: number, mass: number, inertia: number): void;
    applyForce (i: number, r: number, x: number, z: number, offsetX: number, offsetZ: number): void;
    applyImpulse (i: number, r: number, x: number, z: number, angular: number): void;
    applyTorque (i: number, r: number, torque: number): void;
    setAwake (i: number, r: number, awake: boolean): void;
    isAwake (i: number, r: number): number;
    clearForces (i: number, r: number): void;
    enableBodySleep (i: number, r: number, sleep: boolean): void;
    setSleepThreshold (i: number, r: number, threshold: number): void;
    setBullet (i: number, r: number, enabled: boolean): void;
    setGravityScale (i: number, r: number, scale: number): void;
    setLinearDamping (i: number, r: number, damping: number): void;
    setAngularDamping (i: number, r: number, damping: number): void;
    createShape (
        i: number, r: number, circle: boolean, hx: number, hz: number, x: number, z: number,
        friction: number, restitution: number, sensor: boolean, category: number, mask: number, contacts: boolean,
    ): void;
    destroyShape (i: number, r: number, updateMass: boolean): void;
    setGeometry (i: number, r: number, circle: boolean, hx: number, hz: number, x: number, z: number): void;
    setSurface (i: number, r: number, friction: number, restitution: number): void;
    setFilter (i: number, r: number, category: number, mask: number): void;
    enableContacts (i: number, r: number, enabled: boolean): void;
    hasContacts (i: number, r: number): number;
    readEvents (world: WorldId, sensor: boolean): number;
    readManifold (i: number, world: number, generation: number): number;
    cast (
        world: WorldId, x: number, z: number, dx: number, dz: number, mask: number,
        sensors: boolean, closest: boolean, count: number, radius: number,
    ): number;
}

const POSE_WORDS = 6;
const DRIVE_WORDS = 4;
const PAIR_WORDS = 7;
const HIT_VALUES = 7;
const EMPTY_EVENTS = { begin: [], end: [] };

export class WasmBox2D3 {
    private readonly _offset: number;
    private _scratch: Float64Array;
    private _moves?: Uint32Array;
    private _poseWords = new Uint32Array(0);
    private _poseFloats = new Float32Array(0);
    private _driveWords!: Uint32Array;
    private _driveFloats!: Float32Array;

    constructor (private readonly _wasm: Box2DExports) {
        this._offset = _wasm.scratch();
        this._scratch = new Float64Array(_wasm.memory.buffer, this._offset, 16);
    }

    // memory.grow detaches old views. Refresh only after a call into Wasm.
    private get scratch (): Float64Array {
        const buffer = this._wasm.memory.buffer;
        if (this._scratch.buffer !== buffer) this._scratch = new Float64Array(buffer, this._offset, 16);
        return this._scratch;
    }

    fork (): WasmBox2D3 { return new WasmBox2D3(this._wasm); }

    createWorld (gx: number, gz: number, sleep: boolean): WorldId {
        const id = this._wasm.createWorld(gx, gz, sleep);
        if (!id) throw new Error(getError(9646));
        return id;
    }

    destroyWorld (w: WorldId): void { this._wasm.destroyWorld(w); }
    enableSleeping (w: WorldId, v: boolean): void { this._wasm.enableSleeping(w, v); }
    setGravity (w: WorldId, gx: number, gz: number): void { this._wasm.setGravity(w, gx, gz); }

    // Only used between the last user operation and step. A previous step,
    // query or another world may have grown memory and detached our views.
    reserveDrives (w: WorldId, count: number): void {
        const offset = this._wasm.reserveDrives(w, count);
        const buffer = this._wasm.memory.buffer;
        const words = this._driveWords;
        const size = count * DRIVE_WORDS;
        if (words?.buffer === buffer && words.byteOffset === offset && words.length >= size) return;
        this._driveWords = new Uint32Array(buffer, offset, size);
        this._driveFloats = new Float32Array(buffer, offset, size);
    }

    writeDrive (index: number, b: BodyId, x: number, z: number): void {
        const i = index * DRIVE_WORDS;
        this._driveWords[i] = b.index1;
        this._driveWords[i + 1] = b.revision;
        this._driveFloats[i + 2] = x;
        this._driveFloats[i + 3] = z;
    }

    step (w: WorldId, dt: number, substeps: number, driveCount = 0): number {
        const offset = this._wasm.step(w, dt, substeps, driveCount);
        const count = this.scratch[0];
        if (!count) return 0;
        const size = count * POSE_WORDS;
        if (size > this._poseWords.length) {
            this._poseWords = new Uint32Array(Math.max(size, this._poseWords.length * 2));
            this._poseFloats = new Float32Array(this._poseWords.buffer);
        }
        // Transform callbacks can destroy a body or trigger a query in the same world.
        const buffer = this._wasm.memory.buffer;
        if (this._moves?.buffer !== buffer || this._moves.byteOffset !== offset || this._moves.length !== size) {
            this._moves = new Uint32Array(buffer, offset, size);
        }
        this._poseWords.set(this._moves);
        return count;
    }

    forEachPose (count: number, apply: (index: number, revision: number, x: number, z: number, c: number, s: number) => void): void {
        const ids = this._poseWords;
        const values = this._poseFloats;
        for (let i = 0; i < count * POSE_WORDS; i += POSE_WORDS) {
            apply(ids[i], ids[i + 1], values[i + 2], values[i + 3], values[i + 4], values[i + 5]);
        }
    }

    createBody (w: WorldId, type: B2BodyType, x: number, z: number, c: number, s: number, opts: BodyCreateOpts): BodyId {
        this._wasm.createBody(
            w,
            type,
            x,
            z,
            c,
            s,
            opts.linearDamping,
            opts.angularDamping,
            opts.gravityScale,
            opts.bullet,
            opts.allowSleep,
            opts.lockX,
            opts.lockY,
            opts.fixedRotation,
        );
        const values = this.scratch;
        return { index1: values[0], revision: values[1] };
    }

    destroyBody (b: BodyId): void { this._wasm.destroyBody(b.index1, b.revision); }

    bodySetTransform (b: BodyId, x: number, z: number, angle: number): void {
        this._wasm.setTransform(b.index1, b.revision, x, z, Math.cos(angle), Math.sin(angle));
    }

    bodySetLinearVelocity (b: BodyId, x: number, z: number): void {
        this._wasm.setLinearVelocity(b.index1, b.revision, x, z);
    }

    bodyGetLinearVelocity (b: BodyId, out: IVec3Like): void {
        this._wasm.getLinearVelocity(b.index1, b.revision);
        const v = this.scratch;
        out.x = v[0];
        out.y = 0;
        out.z = v[1];
    }

    bodySetAngularVelocity (b: BodyId, v: number): void { this._wasm.setAngularVelocity(b.index1, b.revision, v); }
    bodyGetAngularVelocity (b: BodyId): number { return this._wasm.getAngularVelocity(b.index1, b.revision); }
    bodySetType (b: BodyId, type: B2BodyType): void { this._wasm.setBodyType(b.index1, b.revision, type); }
    bodySetAwake (b: BodyId, v: boolean): void { this._wasm.setAwake(b.index1, b.revision, v); }
    bodyEnableSleeping (b: BodyId, v: boolean): void { this._wasm.enableBodySleep(b.index1, b.revision, v); }
    bodyClearForces (b: BodyId): void { this._wasm.clearForces(b.index1, b.revision); }
    bodyIsAwake (b: BodyId): boolean { return !!this._wasm.isAwake(b.index1, b.revision); }
    bodyEnable (b: BodyId, v: boolean): void { this._wasm.enableBody(b.index1, b.revision, v); }
    bodySetGravityScale (b: BodyId, v: number): void { this._wasm.setGravityScale(b.index1, b.revision, v); }
    bodySetLinearDamping (b: BodyId, v: number): void { this._wasm.setLinearDamping(b.index1, b.revision, v); }
    bodySetAngularDamping (b: BodyId, v: number): void { this._wasm.setAngularDamping(b.index1, b.revision, v); }
    bodySetBullet (b: BodyId, v: boolean): void { this._wasm.setBullet(b.index1, b.revision, v); }

    bodySetSleepThreshold (b: BodyId, v: number): void {
        this._wasm.setSleepThreshold(b.index1, b.revision, v);
    }

    bodySetMotionLocks (b: BodyId, lockX: boolean, lockZ: boolean, fixed: boolean): void {
        this._wasm.setMotionLocks(b.index1, b.revision, lockX, lockZ, fixed);
    }

    bodySetMass (b: BodyId, mass: number, inertia = 0): void {
        this._wasm.setMass(b.index1, b.revision, mass, inertia);
    }

    bodyApplyForce (b: BodyId, x: number, z: number, offsetX: number, offsetZ: number): void {
        this._wasm.applyForce(b.index1, b.revision, x, z, offsetX, offsetZ);
    }

    bodyApplyImpulse (b: BodyId, x: number, z: number, angular: number): void {
        this._wasm.applyImpulse(b.index1, b.revision, x, z, angular);
    }

    bodyApplyTorque (b: BodyId, torque: number): void {
        this._wasm.applyTorque(b.index1, b.revision, torque);
    }

    createShape (b: BodyId, circle: boolean, hx: number, hz: number, x: number, z: number, s: ShapeCreateOpts): ShapeId {
        // Box2D takes the geometric mean. Squaring first reproduces Bullet's product.
        this._wasm.createShape(
            b.index1,
            b.revision,
            circle,
            hx,
            hz,
            x,
            z,
            s.friction * s.friction,
            s.restitution,
            s.isSensor,
            s.categoryBits,
            s.maskBits,
            s.enableContactEvents,
        );
        const v = this.scratch;
        return { index1: v[0], revision: v[1] };
    }

    destroyShape (s: ShapeId, updateMass: boolean): void { this._wasm.destroyShape(s.index1, s.revision, updateMass); }
    shapeEnableContactEvents (s: ShapeId, v: boolean): void { this._wasm.enableContacts(s.index1, s.revision, v); }
    shapeHasContacts (s: ShapeId): boolean { return !!this._wasm.hasContacts(s.index1, s.revision); }

    shapeSetGeometry (s: ShapeId, circle: boolean, hx: number, hz: number, x: number, z: number): void {
        this._wasm.setGeometry(s.index1, s.revision, circle, hx, hz, x, z);
    }

    shapeSetSurface (s: ShapeId, friction: number, restitution: number): void {
        this._wasm.setSurface(s.index1, s.revision, friction * friction, restitution);
    }

    shapeSetFilter (s: ShapeId, category: number, mask: number): void {
        this._wasm.setFilter(s.index1, s.revision, category, mask);
    }

    readEvents (w: WorldId, sensor: boolean): { begin: ContactPair[]; end: ContactPair[] } {
        const offset = this._wasm.readEvents(w, sensor);
        const v = this.scratch;
        if (!v[1]) return EMPTY_EVENTS;
        const begin: ContactPair[] = [];
        const end: ContactPair[] = [];
        const split = v[0] * PAIR_WORDS;
        const words = new Uint32Array(this._wasm.memory.buffer, offset, v[1] * PAIR_WORDS);
        for (let i = 0; i < words.length; i += PAIR_WORDS) {
            const pair: ContactPair = {
                shapeA: { index1: words[i], revision: words[i + 1] },
                shapeB: { index1: words[i + 2], revision: words[i + 3] },
            };
            if (!sensor) pair.contactId = { index1: words[i + 4], world0: words[i + 5], generation: words[i + 6] };
            (i < split ? begin : end).push(pair);
        }
        return { begin, end };
    }

    getContactManifold (id: ContactId, out: ContactManifold): ContactManifold | null {
        const count = this._wasm.readManifold(id.index1, id.world0, id.generation);
        if (!count) return null;
        const v = this.scratch;
        out.normalX = v[0];
        out.normalY = v[1];
        for (let i = 0; i < count; ++i) {
            const point = out.points[i] ?? (out.points[i] = { ax: 0, ay: 0, bx: 0, by: 0 });
            point.ax = v[2 + i * 4];
            point.ay = v[3 + i * 4];
            point.bx = v[4 + i * 4];
            point.by = v[5 + i * 4];
        }
        out.points.length = count;
        return out;
    }

    castAll (
        w: WorldId,
        x: number,
        z: number,
        dx: number,
        dz: number,
        mask: number,
        queryTrigger: boolean | undefined,
        proxy: SweepProxy | null,
        closest: boolean,
    ): RayHit[] {
        const hits: RayHit[] = [];
        if (!mask || (!dx && !dz)) return hits;
        if (proxy) {
            if (!(proxy.radius >= 0) || !Number.isFinite(proxy.radius)) return hits;
            const v = this.scratch;
            for (let i = 0; i < proxy.count * 2; ++i) {
                if (!Number.isFinite(proxy.points[i])) return hits;
                v[i] = proxy.points[i];
            }
        }
        const offset = this._wasm.cast(w, x, z, dx, dz, mask, queryTrigger !== false, closest, proxy?.count ?? 0, proxy?.radius ?? 0);
        const count = this.scratch[0];
        if (!count) return hits;
        const values = new Float64Array(this._wasm.memory.buffer, offset, count * HIT_VALUES);
        for (let i = 0; i < values.length; i += HIT_VALUES) {
            hits.push({
                shape: { index1: values[i], revision: values[i + 1] },
                pointX: values[i + 2],
                pointY: values[i + 3],
                normalX: values[i + 4],
                normalY: values[i + 5],
                fraction: values[i + 6],
            });
        }
        if (count > 1) hits.sort((a, b) => a.fraction - b.fraction || a.shape.index1 - b.shape.index1);
        return hits;
    }
}
