import { createWebWorkerFromSource } from '../../../misc/worker';
import { openPackagedProbeWorker, usesPackagedGeometryWorker } from '../../../gi/light-probe/runtime/probe-worker';
import type { ProbePoint, ProbeSceneSnapshot } from '../../../gi/light-probe/runtime/types';
import { encodeSnapshot, GeometryWorkerClient, ProbePoseTimeout } from '../../../gi/light-probe/solvers/geometry-worker-client';
import { pointShadowWorkerSource } from '../../../gi/light-probe/neural/worker-source';

/** Direct point shadows use only a static BVH. Never start the probe bounce solver or trainer. */
export class PointShadowClient extends GeometryWorkerClient {
    constructor (workerScriptPath?: string) {
        super(usesPackagedGeometryWorker ? openPackagedProbeWorker(workerScriptPath) : createWebWorkerFromSource(pointShadowWorkerSource));
    }

    public get isClosed (): boolean { return this.closed; }

    private legacyLayers?: readonly number[];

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
        const reply = await this.request(message, 5_000, [], (request, id) => {
            // Other lights can still have live requests against this scene's BVH.
            request.onTimeout = (): void => {
                if (this.pending.delete(id)) request.reject(new ProbePoseTimeout('Point shadow depth request timed out.'));
            };
        });
        if (reply.type === 'geometry-guide-point-depth-result' && reply.resolution === resolution) {
            if ('noCasters' in reply && reply.noCasters) return undefined;
            const depth = reply.depth instanceof ArrayBuffer ? new Uint16Array(reply.depth) : reply.depth;
            if (depth instanceof Uint16Array && depth.length === resolution * resolution) return depth;
        }
        throw new Error('Invalid point light depth map.');
    }
}
