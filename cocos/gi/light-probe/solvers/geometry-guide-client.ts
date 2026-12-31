import type { ProbePlanarSite, ProbePlanarRayCount, ProbeSurfaceCacheSites, ProbeSurfaceCacheStatistics } from '../../cache/surface/types';
import type { IWorker } from '../../../misc/worker';
import type { ProbeLightKind, ProbePlacement, ProbePoint, ProbeSceneSnapshot, ProbeSpotAperture } from '../runtime/types';
import { usesPackagedGeometryWorker } from '../runtime/probe-worker';
import type { ProbeBounceStage } from '../runtime/probe-bounce-stage';
import { encodeSnapshot, ProbePoseTimeout } from './geometry-worker-client';
import { decodeReceiverVisibility, ProbeOcclusionClient } from './probe-occlusion-client';
import type { GuideEvaluationValues, GuideMessage, GuideProgress, PendingRequest, ProbeGeometryInitialization } from './geometry-worker-client';

export { copyProbeSceneSnapshot, ProbeOcclusionClient } from './probe-occlusion-client';
export type { ProbeGeometryStatistics, ProbeReceiverVisibilityInitialization } from './probe-occlusion-client';
export type { ProbePlanarSite, ProbePlanarRayCount, ProbeSurfaceCacheSites, ProbeSurfaceCacheStatistics } from '../../cache/surface/types';

const maxCooperativeRequestMs = 60_000;
const mobileLocalEvaluationIdleMs = 15_000;

// Keep accepting requests from projects authored with the experimental backend.
export type ProbeGeometryBackendPreference = 'worker' | 'webgpu-resident';

export interface ProbeGeometryPose {
    input: readonly number[];
    kind: ProbeLightKind;
    range?: number;
    aperture?: ProbeSpotAperture;
}

interface ProbeGeometryOptions {
    placement?: ProbePlacement;
    spotRays?: number;
    maximumBounces?: number;
    surfaceCache?: ArrayBuffer | null;
    /** A dedicated Worker only needs the paths that its solver can request. */
    runtimePaths?: 'main' | 'geometry';
}

/** Each volume owns one static geometry snapshot in its Worker session. */
export class ProbeGeometryGuideClient extends ProbeOcclusionClient {
    private deferredBounces = false;
    private mainPrepared = false;
    public readonly backendReason?: string;

    constructor (worker: IWorker, preferred: ProbeGeometryBackendPreference = 'worker') {
        super(worker);
        if (preferred === 'webgpu-resident') {
            this.backendReason = 'The experimental WebGPU geometry backend is unavailable. Using the geometry Worker.';
        }
    }

    // Packaged games may still have the Worker from an older build template.
    public get supportsDeferredBounces (): boolean { return this.deferredBounces; }
    public get backend (): 'worker' { return 'worker'; }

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
            cooperative: usesPackagedGeometryWorker,
        };
        const reply = await this.requestSolver(message, 30_000, encoded.transfer, usesPackagedGeometryWorker);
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
        const statistics = { ...reply.statistics, backend: this.backend, backendReason: this.backendReason };
        const visibility = decodeReceiverVisibility(reply);
        this.mainPrepared = true;
        return { statistics, positions: layout, ...visibility };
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
        if (stage?.aborted) return null;
        const reply = await this.requestSolver(
            {
                type: 'geometry-guide-evaluate',
                poses: [pose],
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
        this.mainPrepared = false;
    }

    public async prepareReceivers (positions: readonly ProbePoint[]): Promise<void> {
        const reply = await this.requestSolver({ type: 'geometry-guide-prepare-receivers', positions }, 10_000, [], usesPackagedGeometryWorker);
        if (reply.type !== 'geometry-guide-receivers-ready' || reply.statistics?.probeCount !== positions.length) {
            throw new Error('Invalid local probe receiver layout.');
        }
    }

    public async evaluateReceivers (poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        return this.evaluateBatch('geometry-guide-evaluate-receivers', poses, coefficientCount);
    }

    public async preparePlanarReceivers (sites: readonly ProbePlanarSite[], raysPerSite: ProbePlanarRayCount): Promise<void> {
        const reply = await this.requestSolver({ type: 'geometry-guide-prepare-planar', sites, raysPerSite }, 10_000, [], usesPackagedGeometryWorker);
        if (reply.type !== 'geometry-guide-planar-ready' || reply.siteCount !== sites.length || reply.raysPerSite !== raysPerSite) {
            throw new Error('Invalid planar probe receiver layout.');
        }
    }

    public async evaluatePlanarReceivers (poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        return this.evaluateBatch('geometry-guide-evaluate-planar', poses, coefficientCount);
    }

    private async evaluateBatch (type: string, poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]> {
        const cooperative = usesPackagedGeometryWorker;
        const timeout = cooperative && type !== 'geometry-guide-evaluate' ? mobileLocalEvaluationIdleMs : 5_000;
        const reply = await this.requestSolver({ type, poses, cooperative }, timeout, [], cooperative);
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

    protected handleProgress (data: GuideMessage, request: PendingRequest): boolean {
        if (data.type === 'geometry-guide-progress') {
            request.refreshTimer?.();
            return true;
        }
        if (data.type === 'geometry-guide-first-bounce') {
            clearTimeout(request.timer);
            this.continueBounces(data, request).catch((error: unknown) => this.destroy(new Error(String(error))));
            return true;
        }
        return false;
    }

    private requestSolver (
        message: { type: string; [key: string]: unknown },
        timeout: number,
        transfer: ArrayBuffer[] = [],
        cooperative = false,
        firstBounce: PendingRequest['firstBounce'] = undefined,
        stage: ProbeBounceStage | undefined = undefined,
    ): Promise<GuideMessage> {
        if (!cooperative && !stage && !firstBounce) return this.request(message, timeout, transfer);
        return this.request(message, timeout, transfer, (request, id, timedOut) => {
            request.firstBounce = firstBounce;
            if (cooperative) {
                const deadline = Date.now() + maxCooperativeRequestMs;
                request.refreshTimer = (): void => {
                    // Local work may wait behind other slices. Keep an inactivity
                    // watchdog and a bound on total time for each queued request.
                    clearTimeout(request.timer);
                    request.timer = setTimeout(timedOut, Math.min(timeout, Math.max(0, deadline - Date.now())));
                };
            }
            // Sparse planes borrow the main solver. Their watchdog must not close
            // the field's session or reject unrelated pending probe updates.
            const sharedPlane = this.mainPrepared && (message.type === 'geometry-guide-prepare-planar'
                || message.type === 'geometry-guide-evaluate-planar');
            const keepSession = usesPackagedGeometryWorker && cooperative && (message.type === 'geometry-guide-evaluate' || sharedPlane);
            if (!stage && !keepSession) return;
            const interrupt = (expired: boolean): void => {
                if (this.pending.get(id) !== request) return;
                this.pending.delete(id);
                clearTimeout(request.timer);
                try {
                    this.worker.postMessage({
                        type: 'geometry-guide-continue-bounces',
                        id,
                        resume: false,
                        interrupt: true,
                        ...(expired && { expired: true }),
                        ...(usesPackagedGeometryWorker ? { packaged: true } : {}),
                    });
                } catch (error) {
                    const failure = new Error(`Could not interrupt a geometry probe refinement: ${String(error)}`);
                    this.destroy(failure);
                    request.reject(failure);
                    return;
                }
                if (expired) request.reject(new ProbePoseTimeout('Geometry probe request timed out in the shared Worker queue.'));
                else request.resolve({ type: 'geometry-guide-cancelled', id });
            };
            if (keepSession) request.onTimeout = (): void => interrupt(true);
            if (!stage) return;
            const { resolve, reject } = request;
            request.resolve = (reply): void => {
                stage.interrupt = undefined;
                resolve(reply);
            };
            request.reject = (error): void => {
                stage.interrupt = undefined;
                reject(error);
            };
            stage.interrupt = (): void => interrupt(false);
        });
    }
}
