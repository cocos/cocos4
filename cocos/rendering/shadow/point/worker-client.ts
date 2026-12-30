import { createWebWorkerFromSource } from '../../../misc/worker';
import { openPackagedProbeWorker, usesPackagedGeometryWorker } from '../../../gi/light-probe/runtime/probe-worker';
import type { ProbePoint, ProbeSceneSnapshot } from '../../../gi/light-probe/runtime/types';
import { encodeSnapshot, GeometryWorkerClient, ProbePoseTimeout } from '../../../gi/light-probe/solvers/geometry-worker-client';
import type { GuideMessage } from '../../../gi/light-probe/solvers/geometry-worker-client';
import { pointShadowWorkerSource } from '../../../gi/light-probe/neural/worker-source';

const depthTimeout = 5_000;

/** Reject at the deadline, but let the solver wait for the serial Worker before retrying. */
export class PointShadowTimeout extends ProbePoseTimeout {
    constructor (public readonly drained?: Promise<void>) {
        super('Point shadow depth request timed out.');
    }
}

/** Direct point shadows use only a static BVH. Never start the probe bounce solver or trainer. */
export class PointShadowClient extends GeometryWorkerClient {
    constructor (workerScriptPath?: string) {
        super(usesPackagedGeometryWorker ? openPackagedProbeWorker(workerScriptPath) : createWebWorkerFromSource(pointShadowWorkerSource));
    }

    public get isClosed (): boolean { return this.closed; }

    private legacyLayers?: readonly number[];
    private lastReplyId = 0;
    private lastReplyTime = -Infinity;
    private recoveryTimer?: ReturnType<typeof setTimeout>;
    private readonly expired: Map<number, () => void> = new Map();

    protected handleProgress (data: GuideMessage): boolean {
        // Point tiles run synchronously in submission order. A newer reply also proves
        // earlier work finished, even if its own response was lost in transit.
        if (data.id > this.lastReplyId) {
            this.lastReplyId = data.id;
            this.lastReplyTime = performance.now();
        }
        if (this.expired.size) {
            for (const [id, resume] of this.expired) {
                if (id > data.id) continue;
                this.pending.delete(id);
                this.expired.delete(id);
                resume();
            }
            if (!this.expired.size) {
                clearTimeout(this.recoveryTimer);
                this.recoveryTimer = undefined;
            }
        }
        return false;
    }

    public destroy (error?: Error): void {
        clearTimeout(this.recoveryTimer);
        super.destroy(error);
        for (const resume of this.expired.values()) resume();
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
        if (usesPackagedGeometryWorker && !('casterLayers' in reply)) this.legacyLayers = casterLayers;
    }

    public async evaluatePointDepth (
        position: ProbePoint,
        range: number,
        resolution: number,
        initialRange?: number,
        visibility = -1,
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
        const reply = await this.request(message, depthTimeout, [], (request, id, timedOut) => {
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
                // Retain expired IDs until the Worker catches up. A lone light keeps
                // its normal retry. For a stalled group, allow one recovery round
                // after two more windows of silence in case replies were lost.
                const drained = new Promise<void>((resume) => { this.expired.set(id, resume); });
                if (this.expired.size === this.pending.size && this.recoveryTimer === undefined) {
                    this.recoveryTimer = setTimeout(() => {
                        // Any one light may have been disabled or disposed in the meantime.
                        for (const resume of this.expired.values()) resume();
                    }, this.pending.size === 1 ? 0 : 2 * depthTimeout);
                }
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
