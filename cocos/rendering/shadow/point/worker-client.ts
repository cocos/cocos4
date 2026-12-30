import { createWebWorkerFromSource } from '../../../misc/worker';
import { openPackagedProbeWorker, usesPackagedGeometryWorker } from '../../../gi/light-probe/runtime/probe-worker';
import type { ProbePoint, ProbeSceneSnapshot } from '../../../gi/light-probe/runtime/types';
import { encodeSnapshot, GeometryWorkerClient } from '../../../gi/light-probe/solvers/geometry-worker-client';
import { pointShadowWorkerSource } from '../../../gi/light-probe/neural/worker-source';

/** Direct point shadows use only a static BVH. Never start the probe bounce solver or trainer. */
export class PointShadowClient extends GeometryWorkerClient {
    constructor (workerScriptPath?: string) {
        super(usesPackagedGeometryWorker ? openPackagedProbeWorker(workerScriptPath) : createWebWorkerFromSource(pointShadowWorkerSource));
    }

    public get isClosed (): boolean { return this.closed; }

    public async prepareReceiverScene (snapshot: ProbeSceneSnapshot): Promise<void> {
        const encoded = encodeSnapshot(snapshot);
        // Keep the receiver handshake for mini games that still have an older packaged Worker.
        const message = { type: 'geometry-guide-init-receiver-scene', pointShadow: true, snapshot: encoded.snapshot };
        const reply = await this.request(message, 30_000, encoded.transfer);
        if (reply.type !== 'geometry-guide-receivers-ready' || reply.statistics?.probeCount !== 0) {
            throw new Error('Invalid point shadow scene.');
        }
    }

    public async evaluatePointDepth (position: ProbePoint, range: number, resolution: number, initialRange?: number): Promise<Uint16Array> {
        const reply = await this.request({ type: 'geometry-guide-point-depth', position, range, resolution, initialRange }, 5_000);
        if (reply.type === 'geometry-guide-point-depth-result' && reply.resolution === resolution) {
            const depth = reply.depth instanceof ArrayBuffer ? new Uint16Array(reply.depth) : reply.depth;
            if (depth instanceof Uint16Array && depth.length === resolution * resolution) return depth;
        }
        throw new Error('Invalid point light depth map.');
    }
}
