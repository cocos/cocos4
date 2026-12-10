import type { IWorker } from '../../../misc/worker';
import type { ProbeLightKind, ProbePlacement, ProbePoint, ProbeSceneSnapshot } from './types';
import type { ProbeDepthVisibilityData } from './probe-visibility';
import type { ProbeReceiverOccluders } from './exact-probe-visibility';

export interface ProbeGeometryPose {
    input: readonly number[];
    kind: ProbeLightKind;
    range?: number;
    prediction?: Float32Array;
}

export type ProbePlanarSite = readonly [number, number, number, number, number, number];
export type ProbePlanarRayCount = 32 | 64 | 96;

export interface ProbeGeometryStatistics {
    probeCount: number;
    raysPerProbe: number;
    pathVertices: number;
    maximumBounces: number;
    spotRays?: number;
    receiverVisibility?: 'triangles' | 'depth';
}

interface ProbeGeometryOptions {
    placement?: ProbePlacement;
    spotRays?: number;
    maximumBounces?: number;
}

interface PendingRequest {
    resolve: (message: GuideReply) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

type ProbeGeometryInitialization = { statistics: ProbeGeometryStatistics }
    & ({ occluders: ProbeReceiverOccluders; visibility?: never } | { visibility: ProbeDepthVisibilityData; occluders?: never });

type GuideReply =
    | ({ type: 'geometry-guide-ready'; id: number; positions?: ProbePoint[] } & ProbeGeometryInitialization)
    | { type: 'geometry-guide-receivers-ready'; id: number; statistics: ProbeGeometryStatistics }
    | { type: 'geometry-guide-planar-ready'; id: number; siteCount: number; raysPerSite: number }
    | { type: 'geometry-guide-point-depth-result'; id: number; resolution: number; depth: Uint16Array }
    | { type: 'geometry-guide-result'; id: number; values: Float32Array[] }
    | { type: 'geometry-guide-error'; id: number; message: string };

/** A volume owns one static geometry snapshot in a private Worker. */
export class ProbeGeometryGuideClient {
    private readonly pending = new Map<number, PendingRequest>();
    private nextId = 0;
    private closed = false;

    constructor (private readonly worker: IWorker) {
        worker.onMessage((data: GuideReply) => {
            const request = this.pending.get(data?.id);
            if (!request) return;
            clearTimeout(request.timer);
            this.pending.delete(data.id);
            if (data.type === 'geometry-guide-error') request.reject(new Error(data.message));
            else request.resolve(data);
        });
        worker.onError((error: unknown) => {
            const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
            this.destroy(new Error(`Geometry-guided probe Worker failed: ${message}`));
        });
    }

    public async prepare (
        snapshot: ProbeSceneSnapshot,
        positions: readonly ProbePoint[] | null,
        receiverDistance: number,
        options?: ProbeGeometryOptions,
    ): Promise<ProbeGeometryInitialization & { positions: readonly ProbePoint[] }> {
        const message = { type: 'geometry-guide-init', snapshot, positions, receiverDistance, options };
        const transfer = [snapshot.positions.buffer, snapshot.albedos.buffer, snapshot.twoSided.buffer];
        const reply = await this.request(message, 30_000, transfer);
        if (reply.type !== 'geometry-guide-ready' || (!reply.occluders && !reply.visibility)) {
            throw new Error('Invalid geometry-guided probe initialization reply.');
        }
        const layout = reply.positions ?? positions;
        const count = positions?.length ?? options?.placement?.count;
        if (!Array.isArray(layout) || layout.length !== count || reply.statistics?.probeCount !== count
            || !layout.every((point) => point?.length === 3 && point.every(Number.isFinite))) {
            throw new Error('Invalid geometry-guided probe layout reply.');
        }
        return { ...reply, positions: layout };
    }

    public async evaluate (poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        return this.evaluateBatch('geometry-guide-evaluate', poses, coefficientCount);
    }

    public async prepareReceiverScene (snapshot: ProbeSceneSnapshot): Promise<void> {
        const message = { type: 'geometry-guide-init-receiver-scene', snapshot };
        const transfer = [snapshot.positions.buffer, snapshot.albedos.buffer, snapshot.twoSided.buffer];
        const reply = await this.request(message, 30_000, transfer);
        if (reply.type !== 'geometry-guide-receivers-ready' || reply.statistics?.probeCount !== 0) {
            throw new Error('Invalid local probe receiver scene.');
        }
    }

    public async prepareReceivers (positions: readonly ProbePoint[]): Promise<void> {
        const reply = await this.request({ type: 'geometry-guide-prepare-receivers', positions }, 10_000);
        if (reply.type !== 'geometry-guide-receivers-ready' || reply.statistics?.probeCount !== positions.length) {
            throw new Error('Invalid local probe receiver layout.');
        }
    }

    public async evaluateReceivers (poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        return this.evaluateBatch('geometry-guide-evaluate-receivers', poses, coefficientCount);
    }

    public async preparePlanarReceivers (sites: readonly ProbePlanarSite[], raysPerSite: ProbePlanarRayCount): Promise<void> {
        const reply = await this.request({ type: 'geometry-guide-prepare-planar', sites, raysPerSite }, 10_000);
        if (reply.type !== 'geometry-guide-planar-ready' || reply.siteCount !== sites.length || reply.raysPerSite !== raysPerSite) {
            throw new Error('Invalid planar probe receiver layout.');
        }
    }

    public async evaluatePlanarReceivers (poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        return this.evaluateBatch('geometry-guide-evaluate-planar', poses, coefficientCount);
    }

    public async evaluatePointDepth (position: ProbePoint, range: number, resolution: number): Promise<Uint16Array> {
        const reply = await this.request({ type: 'geometry-guide-point-depth', position, range, resolution }, 5_000);
        if (reply.type !== 'geometry-guide-point-depth-result' || reply.resolution !== resolution
            || !(reply.depth instanceof Uint16Array) || reply.depth.length !== resolution * resolution) {
            throw new Error('Invalid point light depth map.');
        }
        return reply.depth;
    }

    private async evaluateBatch (type: string, poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        const reply = await this.request({ type, poses }, 5_000);
        if (reply.type !== 'geometry-guide-result' || !Array.isArray(reply.values) || reply.values.length !== poses.length
            || reply.values.some((value) => !(value instanceof Float32Array) || value.length !== coefficientCount || !value.every(Number.isFinite))) {
            throw new Error('Invalid geometry-guided probe evaluation reply.');
        }
        return reply.values;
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

    private request (message: object, timeout: number, transfer: ArrayBuffer[] = []): Promise<GuideReply> {
        if (this.closed) return Promise.reject(new Error('Geometry-guided probe Worker is unavailable.'));
        const id = ++this.nextId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => this.destroy(new Error('Geometry-guided probe Worker stopped responding.')), timeout);
            this.pending.set(id, { resolve, reject, timer });
            try {
                this.worker.postMessage({ ...message, id }, transfer);
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(error);
            }
        });
    }
}
