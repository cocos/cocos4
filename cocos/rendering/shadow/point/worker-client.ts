import { createWebWorkerFromSource } from '../../../misc/worker';
import { openPackagedProbeWorker, usesPackagedGeometryWorker } from '../../../gi/light-probe/runtime/probe-worker';
import type { ProbePoint, ProbeSceneSnapshot } from '../../../gi/light-probe/runtime/types';
import { encodeSnapshot, GeometryWorkerClient, ProbePoseTimeout } from '../../../gi/light-probe/solvers/geometry-worker-client';
import type { GuideMessage, PendingRequest } from '../../../gi/light-probe/solvers/geometry-worker-client';
import { pointShadowWorkerSource } from '../../../gi/light-probe/neural/worker-source';

const depthTimeout = 5_000;
type DepthRequest = PendingRequest & { owner?: object; pose?: object | null; retryOf?: number };

/** Keep retry backoff relative to the original deadline, even when waiting for the queue to drain. */
export class PointShadowTimeout extends ProbePoseTimeout {
    public readonly expiredAt = performance.now();

    constructor () {
        super('Point shadow depth request timed out.');
    }
}

/** Direct point shadows use only a static BVH. Never start the probe bounce solver or trainer. */
export class PointShadowClient extends GeometryWorkerClient {
    constructor (workerScriptPath?: string) {
        const worker = usesPackagedGeometryWorker ? openPackagedProbeWorker(workerScriptPath) : createWebWorkerFromSource(pointShadowWorkerSource);
        // Observe progress on this shadow session only. The common client correctly
        // drops replies to disposed requests, but they still prove the FIFO advanced.
        super({
            postMessage: (message, transfer) => worker.postMessage(message, transfer),
            terminate: () => worker.terminate(),
            onError: (listener) => worker.onError(listener),
            onMessage: (listener) => worker.onMessage((data: GuideMessage) => {
                if (data?.type === 'geometry-guide-progress') {
                    this.noteProgress(data.id);
                } else if (data?.type === 'geometry-guide-point-depth-result' && (data.noCasters
                    || data.depth?.byteLength === data.resolution * data.resolution * Uint16Array.BYTES_PER_ELEMENT)) {
                    // A legacy Worker can finish the original tile after recovery
                    // starts. It may satisfy that exact retry, but only its own
                    // sequence number proves FIFO progress for sibling lights.
                    const id = this.pending.has(data.id) ? data.id : this.findRetry(data.id);
                    if (id !== undefined) {
                        listener(id === data.id ? data : { ...data, id });
                        this.expired.delete(id);
                    }
                    this.noteReply(data.id);
                } else {
                    listener(data);
                    this.expired.delete(data?.id);
                    this.armRecovery();
                }
            }),
        });
    }

    public get isClosed (): boolean { return this.closed; }

    private legacyLayers?: readonly number[];
    private lastDepthId = 0;
    private lastReplyId = 0;
    private lastReplyTime = -Infinity;
    private recoveryTimer?: ReturnType<typeof setTimeout>;
    private recoveryUsed = false;
    private readonly expired = new Map<number, PointShadowTimeout>();
    private readonly recovery = new WeakMap<object, { id: number; pose: object }>();

    private findRetry (id: number): number | undefined {
        if (!Number.isSafeInteger(id) || id <= 0) return undefined;
        for (const [key, request] of this.pending) {
            if ((request as DepthRequest).retryOf === id) return key;
        }
        return undefined;
    }

    private noteProgress (id: number): void {
        if (this.closed || !Number.isSafeInteger(id) || id <= this.lastReplyId || id > this.lastDepthId) return;
        // A running tile proves earlier FIFO requests have finished. Later lights
        // share this activity deadline, even if the running lamp was disposed.
        this.noteReply(id - 1);
        this.lastReplyTime = performance.now();
        this.cancelRecoveryTimer();
        this.expired.delete(id);
        this.pending.get(id)?.refreshTimer?.();
        this.armRecovery();
    }

    private noteReply (id: number): void {
        if (this.closed || !Number.isSafeInteger(id) || id <= this.lastReplyId || id > this.lastDepthId) return;
        this.lastReplyId = id;
        this.lastReplyTime = performance.now();
        this.recoveryUsed = false;
        this.cancelRecoveryTimer();
        if (this.expired.size) {
            // Tiles are computed serially, so all earlier work also finished.
            this.resumeThrough(id);
            this.armRecovery();
        }
    }

    private resumeThrough (id: number, recovering = false): void {
        for (const [key, timeout] of this.expired) {
            if (key > id) continue;
            const request = this.pending.get(key) as DepthRequest | undefined;
            if (recovering && request?.owner && request.pose) {
                this.recovery.set(request.owner, { id: key, pose: request.pose });
            }
            this.pending.delete(key);
            this.expired.delete(key);
            request?.reject(timeout);
        }
    }

    private cancelRecoveryTimer (): void {
        if (this.recoveryTimer === undefined) return;
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = undefined;
    }

    private armRecovery (): void {
        if (!this.expired.size || this.expired.size !== this.pending.size || this.recoveryUsed || this.recoveryTimer !== undefined) return;
        // Allow one recovery round per uninterrupted stall. A new reply resets
        // both the budget and the wait, even if other expired lights remain.
        this.recoveryTimer = setTimeout(() => {
            this.recoveryTimer = undefined;
            this.recoveryUsed = true;
            this.resumeThrough(this.lastDepthId, true);
        }, 2 * depthTimeout);
    }

    public releaseDepth (owner: object): void {
        this.recovery.delete(owner);
        for (const [id, request] of this.pending) {
            if ((request as DepthRequest).owner !== owner) continue;
            clearTimeout(request.timer);
            this.pending.delete(id);
            this.expired.delete(id);
            request.reject(new PointShadowTimeout());
        }
        // Removing the final live request can leave only expired siblings.
        if (this.expired.size) this.armRecovery();
        else this.cancelRecoveryTimer();
    }

    public destroy (error?: Error): void {
        this.cancelRecoveryTimer();
        super.destroy(error);
        this.expired.clear();
    }

    public async prepareReceiverScene (snapshot: ProbeSceneSnapshot & { casterLayers?: number[] }): Promise<void> {
        const encoded = encodeSnapshot(snapshot);
        // Keep the receiver handshake for mini games that still have an older packaged Worker.
        const { casterLayers } = snapshot;
        const message = { type: 'geometry-guide-init-receiver-scene', pointShadow: true, snapshot: encoded.snapshot, casterLayers };
        const reply = await this.request(message, 30_000, encoded.transfer);
        if (reply.type !== 'geometry-guide-receivers-ready' || reply.statistics?.probeCount !== 0) {
            throw new Error('Invalid point shadow scene.');
        }
        this.lastReplyId = reply.id;
        if (usesPackagedGeometryWorker && !('casterLayers' in reply)) this.legacyLayers = casterLayers;
    }

    public async evaluatePointDepth (
        position: ProbePoint,
        range: number,
        resolution: number,
        initialRange?: number,
        visibility = -1,
        owner: object | undefined = undefined,
        pose: object | null = null,
    ): Promise<Uint16Array | undefined> {
        // A stale packaged Worker cannot filter casters. Preserve all-visible scenes and never publish a wrong shadow.
        const layers = this.legacyLayers;
        if (layers) {
            for (let i = 0; i < layers.length; i += 3) {
                if ((visibility & layers[i + 1]) !== layers[i + 1] && !(visibility & layers[i + 2])) {
                    throw new Error('Rebuild the mini-game point shadow Worker to filter caster layers.');
                }
            }
        }
        const message = { type: 'geometry-guide-point-depth', position, range, resolution, initialRange, visibility, cooperative: true };
        const reply = await this.request(message, depthTimeout, [], (request: DepthRequest, id, timedOut) => {
            this.lastDepthId = id;
            request.owner = owner;
            request.pose = pose;
            if (owner) {
                const recovery = this.recovery.get(owner);
                if (recovery && recovery.pose === pose) request.retryOf = recovery.id;
                this.recovery.delete(owner);
            }
            request.refreshTimer = (): void => {
                clearTimeout(request.timer);
                request.timer = setTimeout(timedOut, depthTimeout);
            };
            request.onTimeout = (): void => {
                // Only older work can delay this tile. A busy sibling must not keep
                // extending the deadline of a lost response.
                if (!owner || id <= this.lastReplyId) {
                    this.pending.delete(id);
                    request.reject(new PointShadowTimeout());
                    this.armRecovery();
                    return;
                }
                const remaining = this.lastReplyTime + depthTimeout - performance.now();
                if (remaining > 0) {
                    request.timer = setTimeout(timedOut, remaining);
                    return;
                }
                // Keep the original promise live. A slow but valid tile can still
                // satisfy the solver until the FIFO advances or recovery takes over.
                this.expired.set(id, new PointShadowTimeout());
                this.armRecovery();
            };
        });
        if (reply.type === 'geometry-guide-point-depth-result' && reply.resolution === resolution) {
            if (reply.noCasters) return undefined;
            const depth = reply.depth instanceof ArrayBuffer ? new Uint16Array(reply.depth) : reply.depth;
            if (depth instanceof Uint16Array && depth.length === resolution * resolution) return depth;
        }
        throw new Error('Invalid point light depth map.');
    }
}
