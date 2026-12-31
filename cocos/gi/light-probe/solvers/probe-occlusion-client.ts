import { warn } from '../../../core';
import type { ProbeSurfaceCacheStatistics } from '../../cache/surface/types';
import type { ProbePoint, ProbeSceneSnapshot } from '../runtime/types';
import { encodeSnapshot, GeometryWorkerClient } from './geometry-worker-client';
import type { ProbeReceiverVisibilityInitialization, ProbeReceiverVisibilityReply } from './geometry-worker-client';

export { copyProbeSceneSnapshot } from '../../cache/surface/types';
export type { ProbePlanarSite, ProbePlanarRayCount, ProbeSurfaceCacheSites, ProbeSurfaceCacheStatistics } from '../../cache/surface/types';
export type { ProbeGeometryStatistics, ProbeReceiverVisibilityInitialization } from './geometry-worker-client';

type ProbeOcclusionInitialization = ProbeReceiverVisibilityInitialization & { surfaceCache?: ProbeSurfaceCacheStatistics };

export function decodeReceiverVisibility (reply: ProbeReceiverVisibilityReply): ProbeReceiverVisibilityInitialization {
    if (reply.occluders) {
        const { bounds, links, triangles, surfaceBias } = reply.occluders;
        return {
            occluders: {
                bounds: bounds instanceof ArrayBuffer ? new Float32Array(bounds) : bounds,
                links: links instanceof ArrayBuffer ? new Int32Array(links) : links,
                triangles: triangles instanceof ArrayBuffer ? new Float32Array(triangles) : triangles,
                surfaceBias,
            },
        };
    }
    const { visibility } = reply;
    const depths = visibility.depths instanceof ArrayBuffer ? new Uint16Array(visibility.depths) : visibility.depths;
    return { visibility: { ...visibility, depths } };
}

/** Fixed probes only require visibility and cache decoding. Keep solver commands out of inference builds. */
export class ProbeOcclusionClient extends GeometryWorkerClient {
    /** Prepare visibility for fixed probes without initializing a light-transport solver. */
    public async prepareProbeOcclusion (
        snapshot: ProbeSceneSnapshot,
        positions: readonly ProbePoint[],
        receiverDistance: number,
        surfaceCache?: ArrayBuffer,
    ): Promise<ProbeOcclusionInitialization> {
        const encoded = encodeSnapshot(snapshot);
        if (surfaceCache) encoded.transfer.push(surfaceCache);
        const message = { type: 'geometry-guide-prepare-occlusion', snapshot: encoded.snapshot, positions, receiverDistance, surfaceCache };
        const reply = await this.request(message, 30_000, encoded.transfer);
        if (reply.type !== 'geometry-guide-occlusion-ready' || (!reply.occluders && !reply.visibility)) {
            throw new Error('Invalid fixed probe occlusion reply.');
        }
        return { ...decodeReceiverVisibility(reply), surfaceCache: reply.surfaceCache };
    }

    /** Decode an authored visibility cache without detaching its BufferAsset storage. */
    public async decodeReceiverVisibilityCache (source: ArrayBuffer): Promise<ArrayBuffer | undefined> {
        const copy = source.slice(0);
        try {
            const reply = await this.request({ type: 'geometry-guide-decode-receiver-cache', source: copy }, 15_000, [copy]);
            if (reply.type === 'geometry-guide-receiver-cache-decoded' && reply.payload instanceof ArrayBuffer) return reply.payload;
            throw new Error('Invalid receiver visibility response.');
        } catch (error) {
            if (!this.closed) {
                warn(`[NeuralProbe] Receiver cache decode failed. Check Worker version and cache. Rebuilding visibility. ${String(error)}`);
            }
            throw error;
        }
    }
}
