import { BUILD, WEBGPU } from 'internal:constants';
import type { IWorker } from '../../../misc/worker';
import { warn } from '../../../core';
import type { ProbeLightKind, ProbePlacement, ProbePoint, ProbeSceneSnapshot, ProbeSpotAperture } from './types';
import type { ProbeDepthVisibilityData } from './probe-visibility';
import type { ProbeReceiverOccluders } from './exact-probe-visibility';
import type { PackagedGeometryGPUData, ProbeGeometryBackendName, ProbeGeometryBackendPreference, ProbeGeometryGPUBackend,
    ProbeGeometryGPUData, ProbeGeometryResidentResult } from './geometry-gpu-contract';
import { usesPackagedGeometryWorker } from './probe-worker';
import { createWebGPUProbeGeometry } from './geometry-webgpu';
import type { ProbeBounceStage } from './probe-bounce-stage';

// Keep the build-time choice outside the downlevel async state machine, so
// non-WebGPU targets can discard the resident solver and its WGSL entirely.
const residentSolver = BUILD && !WEBGPU ? null : createWebGPUProbeGeometry;

export interface ProbeGeometryPose {
    input: readonly number[];
    kind: ProbeLightKind;
    range?: number;
    aperture?: ProbeSpotAperture;
    prediction?: Float32Array;
    confidence?: number;
}

export type ProbePlanarSite = readonly [number, number, number, number, number, number];
export type ProbePlanarRayCount = 32 | 64 | 96;

export interface ProbeSurfaceCacheSites {
    readonly boxes: readonly ProbePoint[];
    readonly fine: readonly ProbePlanarSite[];
    readonly coarse: readonly ProbePlanarSite[];
}

export interface ProbeSurfaceCacheStatistics {
    bvhHits: number;
    probeHits: number;
    planarHits: number;
    entryCount: number;
    pathBytes: number;
}

/** Retain the immutable triangle capture when sending an independent copy to a Worker. */
export function copyProbeSceneSnapshot (snapshot: ProbeSceneSnapshot): ProbeSceneSnapshot {
    return { ...snapshot, positions: snapshot.positions.slice(), albedos: snapshot.albedos.slice(), twoSided: snapshot.twoSided.slice() };
}

export interface ProbeGeometryStatistics {
    probeCount: number;
    raysPerProbe: number;
    pathVertices: number;
    maximumBounces: number;
    spotRays?: number;
    receiverVisibility?: 'triangles' | 'depth';
    backend?: ProbeGeometryBackendName;
    backendReason?: string;
    surfaceCache?: ProbeSurfaceCacheStatistics;
}

interface ProbeGeometryOptions {
    placement?: ProbePlacement;
    spotRays?: number;
    maximumBounces?: number;
    surfaceCache?: ArrayBuffer | null;
    /** A dedicated Worker only needs the paths that its solver can request. */
    runtimePaths?: 'main' | 'geometry';
}

interface PendingRequest {
    resolve: (message: GuideReply) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    refreshTimer?: () => void;
    firstBounce?: (values: GuideEvaluationValues) => Promise<boolean>;
}

export type ProbeReceiverVisibilityInitialization =
    | { occluders: ProbeReceiverOccluders; visibility?: never }
    | { visibility: ProbeDepthVisibilityData; occluders?: never };

type ProbeGeometryInitialization = { statistics: ProbeGeometryStatistics } & ProbeReceiverVisibilityInitialization;
type ProbeOcclusionInitialization = ProbeReceiverVisibilityInitialization & { surfaceCache?: ProbeSurfaceCacheStatistics };

interface PackagedReceiverOccluders {
    bounds: ArrayBuffer;
    links: ArrayBuffer;
    triangles: ArrayBuffer;
    surfaceBias: number;
}

type PackagedDepthVisibilityData = Omit<ProbeDepthVisibilityData, 'depths'> & { depths: ArrayBuffer };
type ProbeReceiverVisibilityReply =
    | { occluders: ProbeReceiverOccluders | PackagedReceiverOccluders; visibility?: never }
    | { visibility: ProbeDepthVisibilityData | PackagedDepthVisibilityData; occluders?: never };

type GuideEvaluationValues = (Float32Array | ArrayBuffer)[];
type GuideReply =
    | ({ type: 'geometry-guide-ready'; id: number; deferredBounces?: boolean; positions?: ProbePoint[];
        statistics: ProbeGeometryStatistics; gpuData?: PackagedGeometryGPUData }
        & ProbeReceiverVisibilityReply)
    | ({ type: 'geometry-guide-occlusion-ready'; id: number; surfaceCache?: ProbeSurfaceCacheStatistics } & ProbeReceiverVisibilityReply)
    | { type: 'geometry-guide-receivers-ready'; id: number; statistics: ProbeGeometryStatistics }
    | { type: 'geometry-guide-planar-ready'; id: number; siteCount: number; raysPerSite: number }
    | { type: 'geometry-guide-point-depth-result'; id: number; resolution: number; depth: Uint16Array }
    | { type: 'geometry-guide-result'; id: number; values: GuideEvaluationValues }
    | { type: 'geometry-guide-cancelled'; id: number }
    | { type: 'geometry-guide-receiver-cache-decoded'; id: number; payload?: ArrayBuffer }
    | { type: 'geometry-guide-surface-cache-ready'; id: number; cache: ArrayBuffer | null; statistics: ProbeSurfaceCacheStatistics }
    | { type: 'geometry-guide-error'; id: number; message: string };

type GuideProgress = { type: 'geometry-guide-progress'; id: number }
    | { type: 'geometry-guide-first-bounce'; id: number; values: GuideEvaluationValues };
const maxCooperativeRequestMs = 60_000;
const mobileLocalEvaluationIdleMs = 15_000;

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

function encodeSnapshot (snapshot: ProbeSceneSnapshot): {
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

function decodeReceiverVisibility (reply: ProbeReceiverVisibilityReply): ProbeReceiverVisibilityInitialization {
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

/** Each volume owns one static geometry snapshot in its Worker session. */
export class ProbeGeometryGuideClient {
    private readonly pending = new Map<number, PendingRequest>();
    private nextId = 0;
    private closed = false;
    private gpu: ProbeGeometryGPUBackend | null = null;
    private fallbackReason?: string;
    private deferredBounces = false;

    constructor (private readonly worker: IWorker, private readonly preferred: ProbeGeometryBackendPreference = 'worker') {
        worker.onMessage((data: GuideReply | GuideProgress) => {
            const request = this.pending.get(data?.id);
            if (!request) return;
            if (data.type === 'geometry-guide-progress') {
                request.refreshTimer?.();
                return;
            }
            if (data.type === 'geometry-guide-first-bounce') {
                clearTimeout(request.timer);
                this.continueBounces(data, request).catch((error: unknown) => this.destroy(new Error(String(error))));
                return;
            }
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

    // Packaged games may still have the Worker from an older build template.
    public get supportsDeferredBounces (): boolean { return this.deferredBounces; }
    public get backend (): ProbeGeometryBackendName { return this.gpu?.backend ?? 'worker'; }
    public get backendReason (): string | undefined { return this.fallbackReason; }

    public async prepare (
        snapshot: ProbeSceneSnapshot,
        positions: readonly ProbePoint[] | null,
        receiverDistance: number,
        options?: ProbeGeometryOptions,
    ): Promise<ProbeGeometryInitialization & { positions: readonly ProbePoint[] }> {
        const encoded = encodeSnapshot(snapshot);
        const { surfaceCache, ...guideOptions } = options ?? {};
        if (surfaceCache) encoded.transfer.push(surfaceCache);
        const message = {
            type: 'geometry-guide-init',
            snapshot: encoded.snapshot,
            positions,
            receiverDistance,
            options: guideOptions,
            surfaceCache,
            gpuData: !!residentSolver && this.preferred === 'webgpu-resident',
            cooperative: usesPackagedGeometryWorker,
        };
        const reply = await this.request(message, 30_000, encoded.transfer, usesPackagedGeometryWorker);
        if (reply.type !== 'geometry-guide-ready' || (!reply.occluders && !reply.visibility)) {
            throw new Error('Invalid geometry-guided probe initialization reply.');
        }
        this.deferredBounces = reply.deferredBounces === true;
        const layout = reply.positions ?? positions;
        const count = positions?.length ?? options?.placement?.count;
        if (!Array.isArray(layout) || layout.length !== count || reply.statistics?.probeCount !== count
            || !layout.every((point) => point?.length === 3 && point.every(Number.isFinite))) {
            throw new Error('Invalid geometry-guided probe layout reply.');
        }
        if ((reply.statistics.maximumBounces ?? 3) !== (options?.maximumBounces ?? 3)) {
            throw new Error('Geometry Worker returned a different bounce count. Rebuild the packaged Worker.');
        }
        if (this.preferred === 'webgpu-resident') await this.prepareGPU(reply.gpuData);
        const statistics = { ...reply.statistics, backend: this.backend, backendReason: this.backendReason };
        return { statistics, positions: layout, ...decodeReceiverVisibility(reply) };
    }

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

    public async bakeSurfaceCache (
        snapshot: ProbeSceneSnapshot,
        positions: readonly ProbePoint[],
        sites: ProbeSurfaceCacheSites,
        fineRayCount: ProbePlanarRayCount,
        previous?: ArrayBuffer,
        maximumBounces = 3,
    ): Promise<{ cache: ArrayBuffer | null; statistics: ProbeSurfaceCacheStatistics }> {
        const encoded = encodeSnapshot(snapshot);
        if (previous) encoded.transfer.push(previous);
        const reply = await this.request({
            type: 'geometry-guide-bake-surface-cache',
            snapshot: encoded.snapshot,
            positions,
            sites,
            fineRayCount,
            surfaceCache: previous,
            maximumBounces,
        }, 90_000, encoded.transfer);
        if (reply.type !== 'geometry-guide-surface-cache-ready' || (reply.cache !== null && !(reply.cache instanceof ArrayBuffer))) {
            throw new Error('Invalid baked probe surface cache reply.');
        }
        return { cache: reply.cache, statistics: reply.statistics };
    }

    public evaluate (poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        return this.evaluateBatch('geometry-guide-evaluate', poses, coefficientCount);
    }

    /** Publish the first bounce, then resume after the caller has drawn it and accepted the remaining work. */
    public async evaluateProgressively (
        pose: ProbeGeometryPose,
        coefficientCount: number,
        firstBounce: (values: Float32Array) => Promise<boolean>,
        stage?: ProbeBounceStage,
        previewSpotRays?: number,
    ): Promise<Float32Array | null> {
        const reply = await this.request(
            {
                type: 'geometry-guide-evaluate',
                poses: [usesPackagedGeometryWorker && pose.prediction ? { ...pose, prediction: packedBuffer(pose.prediction) } : pose],
                cooperative: true,
                progressive: true,
                ...(stage && { deferRefinement: true }),
                ...(previewSpotRays && pose.kind === 'spot' && { previewSpotRays }),
            },
            5_000,
            [],
            true,
            (values) => firstBounce(this.decodeEvaluation(values, 1, coefficientCount)[0]),
            stage,
        );
        if (reply.type === 'geometry-guide-cancelled') return null;
        if (reply.type !== 'geometry-guide-result') throw new Error('Invalid geometry-guided probe evaluation reply.');
        return this.decodeEvaluation(reply.values, 1, coefficientCount)[0];
    }

    private async continueBounces (data: Extract<GuideProgress, { type: 'geometry-guide-first-bounce' }>, request: PendingRequest): Promise<void> {
        const resume = await request.firstBounce?.(data.values) ?? false;
        if (this.pending.get(data.id) !== request) return;
        request.refreshTimer?.();
        this.worker.postMessage({ type: 'geometry-guide-continue-bounces', id: data.id, resume, packaged: usesPackagedGeometryWorker });
    }

    public async evaluateResident (poses: readonly ProbeGeometryPose[]): Promise<ProbeGeometryResidentResult | null> {
        const gpu = this.gpu;
        if (this.closed || !gpu) return null;
        try {
            const result = await gpu.evaluateResident(poses, (error) => {
                if (!this.closed && this.gpu === gpu) this.useWorker(error);
            });
            if (!this.closed && this.gpu === gpu) return result;
            result.release();
        } catch (error) {
            if (!this.closed && this.gpu === gpu) this.useWorker(error);
        }
        return null;
    }

    public fallbackFromResident (error: unknown): void {
        if (!this.closed && this.backend === 'webgpu-resident') this.useWorker(error);
    }

    private async prepareGPU (packed?: PackagedGeometryGPUData): Promise<void> {
        if (this.closed) return;
        if (!residentSolver) {
            this.useWorker('This build does not include WebGPU.');
            return;
        }
        if (!packed) {
            this.useWorker('Static geometry exceeds the GPU experiment limit.');
            return;
        }
        const data: ProbeGeometryGPUData = {
            paths: new Float32Array(packed.paths),
            offsets: new Uint32Array(packed.offsets),
            weights: new Float32Array(packed.weights),
            positions: new Float32Array(packed.positions),
            bounds: new Float32Array(packed.bounds),
            links: new Int32Array(packed.links),
            triangles: new Float32Array(packed.triangles),
            materials: new Float32Array(packed.materials),
            surfaceBias: packed.surfaceBias,
            raysPerProbe: packed.raysPerProbe,
            spotRays: packed.spotRays,
        };
        try {
            const gpu = await residentSolver(data);
            if (this.closed) gpu.destroy();
            else this.gpu = gpu;
        } catch (error) {
            if (!this.closed) this.useWorker(error);
        }
    }

    private useWorker (error: unknown): void {
        this.releaseGPU();
        this.fallbackReason = String(error);
        warn(`[NeuralProbeGeometry] WebGPU resident fell back to the CPU Worker. ${this.fallbackReason}`);
    }

    private releaseGPU (): void {
        const gpu = this.gpu;
        this.gpu = null;
        try {
            gpu?.destroy();
        } catch (error) {
            warn(`[NeuralProbeGeometry] GPU evaluator cleanup failed. ${String(error)}`);
        }
    }

    public async prepareReceiverScene (
        snapshot: ProbeSceneSnapshot,
        surfaceCache?: ArrayBuffer | null,
        maximumBounces?: number,
        runtimePaths?: 'box' | 'coarse' | 'fine',
    ): Promise<void> {
        const encoded = encodeSnapshot(snapshot);
        if (surfaceCache) encoded.transfer.push(surfaceCache);
        const message = {
            type: 'geometry-guide-init-receiver-scene',
            snapshot: encoded.snapshot,
            surfaceCache,
            maximumBounces: maximumBounces ?? 3,
            runtimePaths,
        };
        const reply = await this.request(message, 30_000, encoded.transfer);
        if (reply.type !== 'geometry-guide-receivers-ready' || reply.statistics?.probeCount !== 0) {
            throw new Error('Invalid local probe receiver scene.');
        }
    }

    public async prepareReceivers (positions: readonly ProbePoint[]): Promise<void> {
        const reply = await this.request({ type: 'geometry-guide-prepare-receivers', positions }, 10_000, [], usesPackagedGeometryWorker);
        if (reply.type !== 'geometry-guide-receivers-ready' || reply.statistics?.probeCount !== positions.length) {
            throw new Error('Invalid local probe receiver layout.');
        }
    }

    public async evaluateReceivers (poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        return this.evaluateBatch('geometry-guide-evaluate-receivers', poses, coefficientCount);
    }

    public async preparePlanarReceivers (sites: readonly ProbePlanarSite[], raysPerSite: ProbePlanarRayCount): Promise<void> {
        const reply = await this.request({ type: 'geometry-guide-prepare-planar', sites, raysPerSite }, 10_000, [], usesPackagedGeometryWorker);
        if (reply.type !== 'geometry-guide-planar-ready' || reply.siteCount !== sites.length || reply.raysPerSite !== raysPerSite) {
            throw new Error('Invalid planar probe receiver layout.');
        }
    }

    public async evaluatePlanarReceivers (poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        return this.evaluateBatch('geometry-guide-evaluate-planar', poses, coefficientCount);
    }

    public async evaluatePointDepth (position: ProbePoint, range: number, resolution: number): Promise<Uint16Array> {
        const reply = await this.request({ type: 'geometry-guide-point-depth', position, range, resolution }, 5_000);
        if (reply.type === 'geometry-guide-point-depth-result' && reply.resolution === resolution) {
            const depth = reply.depth instanceof ArrayBuffer ? new Uint16Array(reply.depth) : reply.depth;
            if (depth instanceof Uint16Array && depth.length === resolution * resolution) return depth;
        }
        throw new Error('Invalid point light depth map.');
    }

    private async evaluateBatch (type: string, poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        // The inference caller still owns its prediction, so never transfer its backing buffer.
        const inputs = usesPackagedGeometryWorker ? poses.map(({ prediction, ...pose }) => (prediction
            ? { ...pose, prediction: packedBuffer(prediction) } : pose)) : poses;
        const cooperative = usesPackagedGeometryWorker;
        const timeout = cooperative && type !== 'geometry-guide-evaluate' ? mobileLocalEvaluationIdleMs : 5_000;
        const reply = await this.request({ type, poses: inputs, cooperative }, timeout, [], cooperative);
        if (reply.type !== 'geometry-guide-result') throw new Error('Invalid geometry-guided probe evaluation reply.');
        return this.decodeEvaluation(reply.values, poses.length, coefficientCount);
    }

    private decodeEvaluation (values: GuideEvaluationValues, count: number, coefficientCount: number): Float32Array[] {
        if (Array.isArray(values) && values.length === count) {
            const decoded = values.map((value) => (usesPackagedGeometryWorker && value instanceof ArrayBuffer ? new Float32Array(value) : value));
            const valid = (value: Float32Array | ArrayBuffer): value is Float32Array => (
                value instanceof Float32Array && value.length === coefficientCount && value.every(Number.isFinite)
            );
            if (decoded.every(valid)) return decoded;
        }
        throw new Error('Invalid geometry-guided probe evaluation reply.');
    }

    public destroy (error = new Error('Geometry-guided probe Worker was closed.')): void {
        if (this.closed) return;
        this.closed = true;
        try {
            this.releaseGPU();
            this.worker.terminate();
        } finally {
            for (const request of this.pending.values()) {
                clearTimeout(request.timer);
                request.reject(error);
            }
            this.pending.clear();
        }
    }

    private request (
        message: object,
        timeout: number,
        transfer: ArrayBuffer[] = [],
        cooperative = false,
        firstBounce: PendingRequest['firstBounce'] = undefined,
        stage: ProbeBounceStage | undefined = undefined,
    ): Promise<GuideReply> {
        if (this.closed) return Promise.reject(new Error('Geometry-guided probe Worker is unavailable.'));
        const id = ++this.nextId;
        return new Promise((resolve, reject) => {
            if (stage?.aborted) {
                resolve({ type: 'geometry-guide-cancelled', id });
                return;
            }
            const timedOut = (): void => this.destroy(new Error('Geometry-guided probe Worker stopped responding.'));
            const interrupt = (): void => {
                if (this.pending.get(id) !== request) return;
                this.pending.delete(id);
                clearTimeout(request.timer);
                request.resolve({ type: 'geometry-guide-cancelled', id });
                try {
                    this.worker.postMessage({
                        type: 'geometry-guide-continue-bounces',
                        id,
                        resume: false,
                        interrupt: true,
                        ...(usesPackagedGeometryWorker && { packaged: true }),
                    });
                } catch (error) {
                    this.destroy(new Error(`Could not interrupt a geometry probe refinement: ${String(error)}`));
                }
            };
            const request: PendingRequest = {
                resolve: (reply): void => {
                    if (stage) stage.interrupt = undefined;
                    resolve(reply);
                },
                reject: (error): void => {
                    if (stage) stage.interrupt = undefined;
                    reject(error);
                },
                timer: setTimeout(timedOut, timeout),
                firstBounce,
            };
            if (cooperative) {
                const deadline = Date.now() + maxCooperativeRequestMs;
                request.refreshTimer = (): void => {
                    // Local work may wait behind other slices. Keep an inactivity
                    // watchdog and a bound on total time for each queued request.
                    clearTimeout(request.timer);
                    request.timer = setTimeout(timedOut, Math.min(timeout, Math.max(0, deadline - Date.now())));
                };
            }
            this.pending.set(id, request);
            if (stage) stage.interrupt = interrupt;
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
