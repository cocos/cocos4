import { createWebWorkerFromSource } from '../../../misc/worker';
import { openPackagedProbeWorker, usesPackagedGeometryWorker } from '../../../gi/light-probe/runtime/probe-worker';
import type { ProbePoint, ProbeSceneSnapshot } from '../../../gi/light-probe/runtime/types';
import { encodeSnapshot, GeometryWorkerClient, ProbePoseTimeout } from '../../../gi/light-probe/solvers/geometry-worker-client';
import type { GuideMessage, PendingRequest } from '../../../gi/light-probe/solvers/geometry-worker-client';
import { pointShadowWorkerSource } from '../../../gi/light-probe/neural/worker-source';

const depthTimeout = 5_000;
type DepthRequest = PendingRequest & { owner?: object };

/** Reject at the deadline, but let the solver wait for the serial Worker before retrying. */
export class PointShadowTimeout extends ProbePoseTimeout {
    constructor (public readonly drained?: Promise<void>) {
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
                listener(data);
                if (data?.type === 'geometry-guide-point-depth-result' && (data.noCasters
                    || data.depth?.byteLength === data.resolution * data.resolution * Uint16Array.BYTES_PER_ELEMENT)) {
                    this.noteReply(data.id);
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
    private readonly expired: Map<number, () => void> = new Map();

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

    private resumeThrough (id: number): void {
        for (const [key, resume] of this.expired) {
            if (key > id) continue;
            this.pending.delete(key);
            this.expired.delete(key);
            resume();
        }
    }

    private cancelRecoveryTimer (): void {
        if (this.recoveryTimer === undefined) return;
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = undefined;
    }

    private armRecovery (lone = false): void {
        if (!this.expired.size || this.expired.size !== this.pending.size || this.recoveryUsed || this.recoveryTimer !== undefined) return;
        // Allow one recovery round per uninterrupted stall. A new reply resets
        // both the budget and the wait, even if other expired lights remain.
        this.recoveryTimer = setTimeout(() => {
            this.recoveryTimer = undefined;
            this.recoveryUsed = true;
            this.resumeThrough(this.lastDepthId);
        }, lone ? 0 : 2 * depthTimeout);
    }

    public releaseDepth (owner: object): void {
        for (const [id, request] of this.pending) {
            if ((request as DepthRequest).owner !== owner) continue;
            clearTimeout(request.timer);
            this.pending.delete(id);
            const resume = this.expired.get(id);
            this.expired.delete(id);
            if (resume) resume();
            else request.reject(new PointShadowTimeout());
        }
        // Removing the final live request can leave only expired siblings.
        if (this.expired.size) this.armRecovery();
        else this.cancelRecoveryTimer();
    }

    public destroy (error?: Error): void {
        this.cancelRecoveryTimer();
        super.destroy(error);
        this.resumeThrough(this.lastDepthId);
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
        const message = { type: 'geometry-guide-point-depth', position, range, resolution, initialRange, visibility };
        const reply = await this.request(message, depthTimeout, [], (request: DepthRequest, id, timedOut) => {
            this.lastDepthId = id;
            request.owner = owner;
            request.onTimeout = (): void => {
                // Only older work can delay this tile. A busy sibling must not keep
                // extending the deadline of a lost response.
                if (id < this.lastReplyId) {
                    this.pending.delete(id);
                    request.reject(new PointShadowTimeout());
                    return;
                }
                const remaining = this.lastReplyTime + depthTimeout - performance.now();
                if (remaining > 0) {
                    request.timer = setTimeout(timedOut, remaining);
                    return;
                }
                const drained = new Promise<void>((resume) => { this.expired.set(id, resume); });
                this.armRecovery(this.pending.size === 1);
                request.reject(new PointShadowTimeout(drained));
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
