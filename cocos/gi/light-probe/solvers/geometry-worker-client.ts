import type { ProbeSurfaceCacheStatistics } from '../../cache/surface/types';
import type { IWorker } from '../../../misc/worker';
import type { ProbePoint, ProbeSceneSnapshot } from '../runtime/types';
import type { ProbeDepthVisibilityData } from '../../visibility/probe-visibility';
import type { ProbeReceiverOccluders } from '../../visibility/exact-probe-visibility';
import { usesPackagedGeometryWorker } from '../runtime/probe-worker';

export interface ProbeGeometryStatistics {
    probeCount: number;
    raysPerProbe: number;
    pathVertices: number;
    maximumBounces: number;
    spotRays?: number;
    receiverVisibility?: 'triangles' | 'depth';
    backend?: 'worker';
    backendReason?: string;
    surfaceCache?: ProbeSurfaceCacheStatistics;
}

/** Only the queued request expired. The initialized solver and its last field are still valid. */
export class ProbePoseTimeout extends Error {}

export interface PendingRequest {
    resolve: (message: GuideMessage) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    refreshTimer?: () => void;
    onTimeout?: () => void;
    firstBounce?: (values: GuideEvaluationValues) => Promise<boolean>;
}

export type ProbeReceiverVisibilityInitialization =
    | { occluders: ProbeReceiverOccluders; visibility?: never }
    | { visibility: ProbeDepthVisibilityData; occluders?: never };

export type ProbeGeometryInitialization = { statistics: ProbeGeometryStatistics } & ProbeReceiverVisibilityInitialization;

interface PackagedReceiverOccluders {
    bounds: ArrayBuffer;
    links: ArrayBuffer;
    triangles: ArrayBuffer;
    surfaceBias: number;
}

type PackagedDepthVisibilityData = Omit<ProbeDepthVisibilityData, 'depths'> & { depths: ArrayBuffer };
export type ProbeReceiverVisibilityReply =
    | { occluders: ProbeReceiverOccluders | PackagedReceiverOccluders; visibility?: never }
    | { visibility: ProbeDepthVisibilityData | PackagedDepthVisibilityData; occluders?: never };

export type GuideEvaluationValues = (Float32Array | ArrayBuffer)[];
type GuideReply =
    | ({ type: 'geometry-guide-ready'; id: number; deferredBounces?: boolean; positions?: ProbePoint[];
        statistics: ProbeGeometryStatistics }
        & ProbeReceiverVisibilityReply)
    | ({ type: 'geometry-guide-occlusion-ready'; id: number; surfaceCache?: ProbeSurfaceCacheStatistics } & ProbeReceiverVisibilityReply)
    | { type: 'geometry-guide-receivers-ready'; id: number; statistics: ProbeGeometryStatistics; casterLayers?: boolean }
    | { type: 'geometry-guide-planar-ready'; id: number; siteCount: number; raysPerSite: number }
    | { type: 'geometry-guide-point-depth-result'; id: number; resolution: number; noCasters?: false; depth: Uint16Array | ArrayBuffer }
    | { type: 'geometry-guide-point-depth-result'; id: number; resolution: number; noCasters: true; depth?: never }
    | { type: 'geometry-guide-result'; id: number; values: GuideEvaluationValues }
    | { type: 'geometry-guide-cancelled'; id: number }
    | { type: 'geometry-guide-receiver-cache-decoded'; id: number; payload?: ArrayBuffer }
    | { type: 'geometry-guide-surface-cache-ready'; id: number; cache: ArrayBuffer | null; statistics: ProbeSurfaceCacheStatistics }
    | { type: 'geometry-guide-error'; id: number; message: string };

export type GuideProgress = { type: 'geometry-guide-progress'; id: number }
    | { type: 'geometry-guide-first-bounce'; id: number; values: GuideEvaluationValues };
export type GuideMessage = GuideReply | GuideProgress;

/** A packaged Worker accepts plain ArrayBuffers in place of typed array views. */
function packedBuffer (data: Float32Array | Uint8Array): ArrayBuffer {
    if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer) return data.buffer;
    return data.slice().buffer as ArrayBuffer;
}

interface PackagedProbeSceneSnapshot {
    positions: ArrayBuffer;
    albedos: ArrayBuffer;
    twoSided: ArrayBuffer;
    lightDomain: ProbeSceneSnapshot['lightDomain'];
}

export function encodeSnapshot (snapshot: ProbeSceneSnapshot): {
    snapshot: ProbeSceneSnapshot | PackagedProbeSceneSnapshot;
    transfer: ArrayBuffer[];
} {
    if (!usesPackagedGeometryWorker) {
        return { snapshot, transfer: [snapshot.positions.buffer, snapshot.albedos.buffer, snapshot.twoSided.buffer] };
    }
    const positions = packedBuffer(snapshot.positions);
    const albedos = packedBuffer(snapshot.albedos);
    const twoSided = packedBuffer(snapshot.twoSided);
    return { snapshot: { positions, albedos, twoSided, lightDomain: snapshot.lightDomain }, transfer: [positions, albedos, twoSided] };
}

/** Common request lifetime for independent static geometry Worker sessions. */
export class GeometryWorkerClient {
    protected readonly pending = new Map<number, PendingRequest>();
    private nextId = 0;
    protected closed = false;

    constructor (protected readonly worker: IWorker) {
        worker.onMessage((data: GuideMessage) => {
            const request = this.pending.get(data?.id);
            if (!request) return;
            if (this.handleProgress?.(data, request)) return;
            clearTimeout(request.timer);
            this.pending.delete(data.id);
            if (data.type === 'geometry-guide-error') request.reject(new Error(data.message));
            else request.resolve(data);
        });
        worker.onError((error: unknown) => {
            const message = String(error && typeof error === 'object' && 'message' in error ? (error as { message: unknown }).message : error);
            this.destroy(new Error(`Geometry-guided probe Worker failed: ${message}`));
        });
    }

    public destroy (error = new Error('Geometry-guided probe Worker was closed.')): void {
        if (this.closed) return;
        this.closed = true;
        try {
            this.worker.terminate();
        } finally {
            for (const request of this.pending.values()) {
                clearTimeout(request.timer);
                request.reject(error);
            }
            this.pending.clear();
        }
    }

    protected handleProgress? (data: GuideMessage, request: PendingRequest): boolean;

    protected request (
        message: object,
        timeout: number,
        transfer: ArrayBuffer[] = [],
        configure: ((request: PendingRequest, id: number, timedOut: () => void) => void) | undefined = undefined,
    ): Promise<GuideMessage> {
        if (this.closed) return Promise.reject(new Error('Geometry-guided probe Worker is unavailable.'));
        const id = ++this.nextId;
        return new Promise((resolve, reject) => {
            const timedOut = (): void => {
                if (request.onTimeout) request.onTimeout();
                else this.destroy(new Error('Geometry-guided probe Worker stopped responding.'));
            };
            const request: PendingRequest = { resolve, reject, timer: setTimeout(timedOut, timeout) };
            configure?.(request, id, timedOut);
            this.pending.set(id, request);
            try {
                this.worker.postMessage(usesPackagedGeometryWorker ? { ...message, id, packaged: true } : { ...message, id }, transfer);
            } catch (error) {
                clearTimeout(request.timer);
                this.pending.delete(id);
                request.reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }
}
