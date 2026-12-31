import { warn } from '../../../core';
import { BufferInfo, BufferUsageBit, MemoryUsageBit } from '../../../gfx';
import type { Buffer, Device } from '../../../gfx';
import { UBONeuralPointShadow } from '../../define';
import type { Scene } from '../../../scene-graph/scene';
import { PointShadowClient, PointShadowTimeout } from './worker-client';
import { ProbePoseTimeout } from '../../../gi/light-probe/solvers/geometry-worker-client';
import type { ProbePoint, ProbeSceneSnapshot } from '../../../gi/light-probe/runtime/types';

export interface PointShadowPose {
    id: string;
    owner?: number;
    visibility?: number;
    position: ProbePoint;
    range: number;
}

const updateInterval = 1000 / 30;
const depthRetryDelayMs = 250;

function compatible (a: PointShadowPose, b: PointShadowPose): boolean {
    return a.id === b.id && a.owner === b.owner && a.range === b.range && a.visibility === b.visibility;
}

function samePose (a: PointShadowPose | null, b: PointShadowPose | null): boolean {
    if (!a || !b) return a === b;
    return compatible(a, b) && a.position.every((value, i) => value === b.position[i]);
}

function distanceSquared (a: PointShadowPose, b: PointShadowPose): number {
    const dx = a.position[0] - b.position[0];
    const dy = a.position[1] - b.position[1];
    const dz = a.position[2] - b.position[2];
    return dx * dx + dy * dy + dz * dz;
}

// Match CCNeuralPointShadowFactor once per light, not once per receiver.
function fadeStart (range: number): number {
    return Math.min(0.32, Math.max(0.06, range / UBONeuralPointShadow.RESOLUTION));
}

function withinFade (captured: PointShadowPose, live: PointShadowPose): boolean {
    const cutoff = 2 * fadeStart(captured.range);
    return distanceSquared(captured, live) < cutoff * cutoff;
}

/** Publishes a single shared depth map per field and coalesces rapid point-light motion. */
export class PointShadowSolver {
    /** Detach all live model bindings before the shared GPU allocation is destroyed. */
    public readonly beforeRelease = new Set<() => void>();
    private readonly bytes = new ArrayBuffer(UBONeuralPointShadow.SIZE);
    private readonly header = new Float32Array(this.bytes, 0, 4);
    private readonly depth = new Uint32Array(this.bytes, this.header.byteLength, UBONeuralPointShadow.DEPTH_VECTORS * 4);
    private readonly owner = new Float32Array(this.bytes, UBONeuralPointShadow.OWNER_OFFSET * 4, 2);
    private buffer: Buffer | null = null;
    private device: Device | null = null;
    private wanted: PointShadowPose | null = null;
    private selectable: PointShadowPose | null = null;
    // Includes empty masks, so an unmoved light with no eligible casters does not request another tile.
    private lastSolved: PointShadowPose | null = null;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private nextUpdate = 0;
    private fastTile = false;
    private pending = false;
    private unavailable = false;

    constructor (
        private readonly trace: (
            position: ProbePoint, range: number, resolution: number, visibility?: number,
        ) => Promise<Uint16Array | null | undefined>,
        private readonly onUpdated: (pose: PointShadowPose | null, milliseconds: number) => void,
        private readonly close: () => void,
    ) {}

    public get pose (): PointShadowPose | null { return this.header[3] > 0 ? this.lastSolved : null; }
    public get wantedPose (): PointShadowPose | null { return this.wanted; }
    public get receiverPose (): PointShadowPose | null { return this.selectable; }
    public get available (): boolean { return !this.unavailable; }

    public getBuffer (device: Device): Buffer {
        if (this.device !== device || !this.buffer) {
            this.releaseBuffer();
            this.device = device;
            this.buffer = device.createBuffer(new BufferInfo(
                BufferUsageBit.UNIFORM | BufferUsageBit.TRANSFER_DST,
                MemoryUsageBit.DEVICE,
                UBONeuralPointShadow.SIZE,
                UBONeuralPointShadow.SIZE,
            ));
            this.buffer.update(this.bytes);
        }
        return this.buffer;
    }

    public setLight (pose: PointShadowPose | null): void {
        if (this.unavailable || samePose(pose, this.wanted)) return;
        this.wanted = pose;
        if (this.lastSolved && (!pose || !compatible(this.lastSolved, pose))) this.clear();
        this.updateSelection();
        // Submit a fresh moving pose before the previous map starts fading. Only
        // spend the extra update on cheap tiles, at most once per 60 Hz frame.
        if (this.fastTile && this.selectable && this.lastSolved
            && distanceSquared(this.lastSolved, this.selectable) >= (fadeStart(this.selectable.range) / 3) ** 2) {
            if (this.timer !== null) clearTimeout(this.timer);
            this.timer = null;
            this.nextUpdate -= updateInterval / 2;
            this.fastTile = false;
        }
        this.schedule();
    }

    private updateSelection (): void {
        const captured = this.pose;
        const live = this.wanted;
        this.selectable = captured && live && withinFade(captured, live) ? live : null;
    }

    public dispose (): void {
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        this.wanted = null;
        this.selectable = null;
        this.unavailable = true;
        this.releaseBuffer();
        this.close();
    }

    private releaseBuffer (): void {
        if (!this.buffer) return;
        for (const detach of this.beforeRelease) detach();
        this.beforeRelease.clear();
        this.buffer.destroy();
        this.buffer = null;
        this.device = null;
    }

    private clear (): void {
        this.lastSolved = null;
        this.selectable = null;
        this.header[3] = 0;
        this.buffer?.update(this.bytes);
        this.onUpdated(null, 0);
    }

    private schedule (): void {
        if (this.unavailable || this.pending || this.timer !== null || !this.wanted || samePose(this.lastSolved, this.wanted)) return;
        const delay = this.nextUpdate - performance.now();
        if (delay <= 0) {
            this.evaluate(this.wanted).catch((reason) => warn(String(reason)));
            return;
        }
        this.timer = setTimeout(() => {
            this.timer = null;
            this.schedule();
        }, delay);
    }

    /** Two 16-bit distances per word. All ones means both rays missed. */
    private packDepth (values: Uint16Array): boolean {
        if (values.length !== this.depth.length * 2) throw new Error('Unexpected point light depth map size.');
        let hit = false;
        for (let i = 0; i < this.depth.length; ++i) {
            const pair = values[2 * i] | (values[2 * i + 1] << 16);
            this.depth[i] = pair;
            if (pair !== -1) hit = true;
        }
        return hit;
    }

    private async evaluate (pose: PointShadowPose): Promise<void> {
        this.pending = true;
        this.fastTile = false;
        const start = performance.now();
        this.nextUpdate = start + updateInterval;
        try {
            const next = await this.trace(pose.position, pose.range, UBONeuralPointShadow.RESOLUTION, pose.visibility);
            if (this.unavailable) return;
            if (next === null) {
                this.unavailable = true;
                this.clear();
                this.close();
                return;
            }
            if (!this.wanted || !compatible(this.wanted, pose)) return;
            // While moving, a nearby tile can improve the shadow. Never replace a
            // closer solution (including a return to the original pose) or clear it on a stale miss.
            if (!samePose(this.wanted, pose)) {
                if (!next || !withinFade(pose, this.wanted)) return;
                if (this.lastSolved && distanceSquared(this.lastSolved, this.wanted) <= distanceSquared(pose, this.wanted)) return;
                if (next.every((value) => value === 0xffff)) return;
            }
            // Eligible geometry can still be completely outside the light sphere.
            if (!next || !this.packDepth(next)) {
                this.clear();
                this.lastSolved = pose;
                return;
            }
            this.header.set(pose.position);
            this.header[3] = pose.range;
            // Each component stays exactly representable even in mediump light arrays.
            const owner = pose.owner ?? 0;
            this.owner[0] = owner & 1023;
            this.owner[1] = owner >>> 10;
            this.lastSolved = pose;
            this.updateSelection();
            this.buffer?.update(this.bytes);
            const elapsed = performance.now() - start;
            this.fastTile = elapsed < updateInterval / 4;
            this.onUpdated(pose, elapsed);
        } catch (reason) {
            if (!this.unavailable) {
                if (reason instanceof ProbePoseTimeout) {
                    // Keep coalescing setLight calls until the queue makes progress.
                    this.nextUpdate = (reason instanceof PointShadowTimeout ? reason.expiredAt : performance.now()) + depthRetryDelayMs;
                    return;
                }
                this.unavailable = true;
                this.clear();
                this.close();
                warn(`Point light shadows are unavailable. ${String(reason)}`);
            }
        } finally {
            this.pending = false;
            this.schedule();
        }
    }
}

type Capture = (cancelled: () => boolean, position: ProbePoint, range: number) => ProbeSceneSnapshot | Promise<ProbeSceneSnapshot>;

interface ShadowGeometry {
    users: number;
    client?: PointShadowClient;
    ready?: Promise<PointShadowClient | null>;
}

// Only automatic shadows have identical caster selection. An explicit root, bounds or
// Worker script belongs to its caller, even when it happens to be in the same scene.
const sceneGeometry = new WeakMap<Scene, ShadowGeometry>();

async function prepareGeometry (
    geometry: ShadowGeometry,
    capture: Capture,
    position: ProbePoint,
    range: number,
    workerPath?: string,
): Promise<PointShadowClient | null> {
    const snapshot = await capture(() => geometry.users === 0, position, range);
    if (!geometry.users || !snapshot.positions.length) return null;
    const client = new PointShadowClient(workerPath);
    geometry.client = client;
    await client.prepareReceiverScene(snapshot);
    return client;
}

/** One in-flight capture and Worker BVH per scene. Each light still owns its depth map and update schedule. */
export function createPointShadowSolver (
    acquireSnapshot: Capture,
    onUpdated: (pose: PointShadowPose | null, milliseconds: number) => void,
    workerScriptPath?: string,
    sharedScene?: Scene,
): PointShadowSolver {
    // A solver may switch light identifiers. Its request owner remains unique and local.
    const requestOwner = {};
    let geometry: ShadowGeometry | undefined;
    let initialRange: number | undefined;
    const release = (): void => {
        if (!geometry) return;
        const held = geometry;
        geometry = undefined;
        if (--held.users === 0) {
            if (sharedScene && sceneGeometry.get(sharedScene) === held) sceneGeometry.delete(sharedScene);
            held.client?.destroy();
        } else {
            held.client?.releaseDepth(requestOwner);
        }
    };
    const solver: PointShadowSolver = new PointShadowSolver(async (position, range, resolution, visibility) => {
        const pose = solver.wantedPose;
        // An idle light may still hold its last valid map after a Worker failure.
        if (sharedScene && geometry?.client?.isClosed) release();
        if (!geometry) {
            const cached = sharedScene && sceneGeometry.get(sharedScene);
            geometry = cached && !cached.client?.isClosed ? cached : { users: 0 };
            ++geometry.users;
            if (sharedScene) {
                sceneGeometry.set(sharedScene, geometry);
                initialRange ??= range;
            }
            // Store the promise, not the snapshot. Its buffers can only be transferred once.
            geometry.ready ??= prepareGeometry(geometry, acquireSnapshot, position, range, workerScriptPath);
        }
        const client = await geometry.ready;
        if (!geometry || !client) return null;
        return client.evaluatePointDepth(position, range, resolution, initialRange, visibility, requestOwner, pose);
    }, onUpdated, release);
    return solver;
}
