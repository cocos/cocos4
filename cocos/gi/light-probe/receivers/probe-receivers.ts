import { USE_RUNTIME_PROBES } from 'internal:constants';
import { Vec3, EPSILON } from '../../../core';
import type { Vec4 } from '../../../core';
import type { Vertex, Tetrahedron } from '../delaunay';
import { SH } from '../sh';
import { finishProbeVisibilityWork } from '../../visibility/probe-visibility';
import type { RuntimeProbeVisibility, RuntimeProbeWeights } from '../../visibility/probe-visibility';
import type { BakedReceiverVisibility, ReceiverVisibilityShape } from '../../cache/receiver/receiver-visibility-cache';
import type { LocalReceiverLighting, ProbeLocalReceivers } from './local-receivers';
import type { NeuralPointShadow } from '../runtime/point-shadow';

/**
 * @engineInternal Visibility and local sampling shared by geometry and neural probes.
 * Only LightProbesData owns serialized state. A baked-only Web build replaces this
 * base class with an empty one, omitting even the receiver methods and generators.
 */
export abstract class ProbeReceivers {
    public abstract get probes (): Vertex[];
    public abstract get tetrahedrons (): Tetrahedron[];
    protected abstract _revision: number;
    protected _runtimeCoefficients: Vec3[][] | null = null;

    /** @engineInternal Opts static receivers into shared, shader-side SH interpolation. */
    public useSharedReceiverSH = false;

    protected _runtimeVisibility: RuntimeProbeVisibility | null = null;
    private _runtimeMovableVisibility: RuntimeProbeVisibility | null = null;
    private _runtimeLocalReceivers: ProbeLocalReceivers | null = null;
    private _runtimePlanarReceivers: ProbeLocalReceivers | null = null;
    private _runtimeCoarsePlanarReceivers: ProbeLocalReceivers | null = null;
    /** @engineInternal Shared static geometry shadow for the active point light. */
    public runtimePointShadow: NeuralPointShadow | null = null;
    private _runtimeVisibilityRevision = 0;

    constructor () {
        if (USE_RUNTIME_PROBES) this.receiverCacheStats = { hits: 0, misses: 0, pending: 0 };
    }

    /** @engineInternal Whether the field supplies automatic visibility for movable receivers. */
    public get hasRuntimeMovableVisibility (): boolean {
        return this._runtimeMovableVisibility !== null;
    }

    /** @engineInternal Geometry-guided fields already reconstruct the incoming light on sparse planes. */
    public get hasRuntimePlanarReceivers (): boolean {
        return !!(this._runtimePlanarReceivers || this._runtimeCoarsePlanarReceivers);
    }

    /** @engineInternal Precompiled receivers use the exact automatic query without a separate depth override. */
    public get hasBakedReceiverVisibility (): boolean {
        return !this._runtimeVisibility && !!this._runtimeMovableVisibility?.readBakedReceiver;
    }

    /** @engineInternal Lookup counts for this visibility revision, independent of the Worker path cache. */
    public declare readonly receiverCacheStats: { hits: number; misses: number; pending: number };

    public getBakedReceiverVisibility (shape: ReceiverVisibilityShape): BakedReceiverVisibility | undefined {
        const record = this.hasBakedReceiverVisibility ? this._runtimeMovableVisibility?.readBakedReceiver?.(shape, this.tetrahedrons) : undefined;
        if (record) ++this.receiverCacheStats.hits;
        else ++this.receiverCacheStats.misses;
        return record;
    }

    /** @engineInternal Used to invalidate receiver weights independently of SH uploads. */
    public get runtimeVisibilityRevision (): number {
        return this._runtimeVisibilityRevision;
    }

    /** @engineInternal Whether a neighbouring probe can support the same visible region. */
    public isRuntimeProbeConnected (index: number, neighbor: number): boolean {
        const query = this._runtimeVisibility ?? this._runtimeMovableVisibility;
        return !query || query(index, this.probes[neighbor].position);
    }

    /** @engineInternal Used only while caching receiver support for a new static layout. */
    public getRuntimeProbeEnclosure (index: number, radius: number): number {
        const query = this._runtimeVisibility ?? this._runtimeMovableVisibility;
        return query?.enclosedFraction?.(index, radius) ?? 0;
    }

    /** @engineInternal Optional local surface solve for static box receivers. */
    public setRuntimeLocalReceivers (receivers: ProbeLocalReceivers | null): void {
        this._runtimeLocalReceivers = receivers;
    }

    /** @engineInternal Enlists six outward face samples without changing the model's trained probe layout. */
    public registerLocalBoxReceiver (points: readonly Readonly<Vec3>[]): LocalReceiverLighting | null {
        return this._runtimeLocalReceivers?.register(points) ?? null;
    }

    /** @engineInternal Optional geometry transport on static planes. */
    public setRuntimePlanarReceivers (receivers: ProbeLocalReceivers | null): void {
        this._runtimePlanarReceivers = receivers;
    }

    /** @engineInternal Enlists the samples of a receiving plane in the local diffuse solve. */
    public registerLocalPlaneReceiver (points: readonly Readonly<Vec3>[], normal: Readonly<Vec3>): LocalReceiverLighting | null {
        return this._runtimePlanarReceivers?.register(points, normal) ?? null;
    }

    /** @engineInternal Geometry transport for static surfaces outside the detailed solve budget. */
    public setRuntimeCoarsePlaneReceivers (receivers: ProbeLocalReceivers | null): void {
        this._runtimeCoarsePlanarReceivers = receivers;
    }

    /** @engineInternal Enlists the corners and center of a static plane for its coarse diffuse result. */
    public registerCoarsePlaneReceiver (
        points: readonly Readonly<Vec3>[],
        normal: Readonly<Vec3>,
        weights?: readonly (RuntimeProbeWeights | null)[],
    ): LocalReceiverLighting | null {
        return this._runtimeCoarsePlanarReceivers?.register(points, normal, weights) ?? null;
    }

    /** @engineInternal Installs a query for the current probe positions. */
    public setRuntimeVisibility (query: RuntimeProbeVisibility | null): void {
        if (query === this._runtimeVisibility) return;
        this._runtimeVisibility = query;
        this.receiverCacheStats.hits = this.receiverCacheStats.misses = 0;
        ++this._runtimeVisibilityRevision;
        ++this._revision;
    }

    /** @engineInternal Installs automatic visibility for movable receivers at this probe layout. */
    public setRuntimeMovableVisibility (query: RuntimeProbeVisibility | null): void {
        if (query === this._runtimeMovableVisibility) return;
        this._runtimeMovableVisibility = query;
        this.receiverCacheStats.hits = this.receiverCacheStats.misses = 0;
        ++this._runtimeVisibilityRevision;
        ++this._revision;
    }

    /** @engineInternal Geometry cuts between SH samples on a static plane. */
    public getRuntimeSurfaceBlockers (origin: Readonly<Vec3>, edgeU: Readonly<Vec3>, edgeV: Readonly<Vec3>, maxSegments: number): readonly number[] {
        return this._runtimeMovableVisibility?.getSurfaceBlockers?.(origin, edgeU, edgeV, maxSegments) ?? [];
    }

    /** @engineInternal Same signed geometry, cooperatively prepared for a game frame budget. */
    public* getRuntimeSurfaceBlockerSteps (
        origin: Readonly<Vec3>,
        edgeU: Readonly<Vec3>,
        edgeV: Readonly<Vec3>,
        maxSegments: number,
    ): Generator<void, readonly number[], undefined> {
        const work = this._runtimeMovableVisibility?.getSurfaceBlockerSteps?.(origin, edgeU, edgeV, maxSegments);
        return work ? (yield* work) ?? [] : this.getRuntimeSurfaceBlockers(origin, edgeU, edgeV, maxSegments);
    }

    /** @engineInternal Visibility of one probe at the receiver's fragment locations. */
    public getRuntimeSurfaceProbeMask (
        origin: Readonly<Vec3>,
        edgeU: Readonly<Vec3>,
        edgeV: Readonly<Vec3>,
        probeIndex: number,
        resolution: 32 | 64 = 32,
    ): Uint32Array | null {
        return this._runtimeMovableVisibility?.getSurfaceProbeMask?.(origin, edgeU, edgeV, probeIndex, resolution) ?? null;
    }

    /** @engineInternal Same exact mask produced in bounded geometry batches. */
    public* getRuntimeSurfaceProbeMaskSteps (
        origin: Readonly<Vec3>,
        edgeU: Readonly<Vec3>,
        edgeV: Readonly<Vec3>,
        probeIndex: number,
        resolution: 32 | 64,
    ): Generator<void, Uint32Array | null, undefined> {
        const work = this._runtimeMovableVisibility?.getSurfaceProbeMaskSteps?.(origin, edgeU, edgeV, probeIndex, resolution);
        return work ? yield* work : this.getRuntimeSurfaceProbeMask(origin, edgeU, edgeV, probeIndex, resolution);
    }

    /** @engineInternal Replaces the indexed probe blocks of an installed runtime field. */
    public updateRuntimeCoefficients (data: Float32Array, indices: readonly number[]): void {
        if (!indices.length) return;
        const runtime = this._runtimeCoefficients;
        const stride = SH.getBasisCount() * 3;
        if (!runtime || data.length !== runtime.length * stride) {
            throw new RangeError('Partial probe updates require a matching runtime field.');
        }
        // Validate the changed blocks before modifying the field that renderers are sampling.
        for (const index of indices) {
            if (!Number.isInteger(index) || index < 0 || index >= runtime.length) {
                throw new RangeError('Runtime probe index is outside the field.');
            }
            const start = index * stride;
            for (let offset = start; offset < start + stride; ++offset) {
                if (!Number.isFinite(data[offset])) throw new RangeError('Runtime probe coefficients must be finite.');
            }
        }
        for (const index of indices) {
            let offset = index * stride;
            for (const coefficient of runtime[index]) {
                coefficient.set(data[offset], data[offset + 1], data[offset + 2]);
                offset += 3;
            }
        }
        ++this._revision;
    }

    /**
     * @engineInternal Filters a runtime interpolation sample using scene visibility.
     * Geometry can invalidate all of the local cell's vertices. In that case,
     * fall back to the nearest visible probe or return no neural contribution.
     */
    public getVisibleRuntimeProbeWeights (
        position: Readonly<Vec3>,
        tetIndex: number,
        weights: Readonly<Vec4>,
        movable = false,
    ): RuntimeProbeWeights | null {
        return finishProbeVisibilityWork(this.getVisibleRuntimeProbeWeightSteps(position, tetIndex, weights, movable, false));
    }

    /** @engineInternal Yield between exact visibility rays, including the nearest-donor search. */
    public* getVisibleRuntimeProbeWeightSteps (
        position: Readonly<Vec3>,
        tetIndex: number,
        weights: Readonly<Vec4>,
        movable: boolean,
        cooperative = true,
    ): Generator<void, RuntimeProbeWeights | null, undefined> {
        const query = this._runtimeVisibility ?? (movable ? this._runtimeMovableVisibility : null);
        // Positions and visibility remain valid even while the runtime SH field is empty.
        if (!query) return null;

        const tetrahedron = this.tetrahedrons[tetIndex];
        const indices: number[] = [];
        const visibleWeights: number[] = [];
        let weightSum = 0;
        if (tetrahedron) {
            const candidates = [tetrahedron.vertex0, tetrahedron.vertex1, tetrahedron.vertex2, tetrahedron.vertex3];
            const interpolationWeights = [weights.x, weights.y, weights.z, weights.w];
            for (const [i, weight] of interpolationWeights.entries()) {
                const index = candidates[i];
                if (index < 0 || !(weight > 0)) continue;
                if (cooperative) yield;
                if (query(index, position)) {
                    indices.push(index);
                    visibleWeights.push(weight);
                    weightSum += weight;
                }
            }
        }

        if (weightSum > EPSILON) {
            return { indices, weights: visibleWeights.map((weight) => weight / weightSum) };
        }

        let nearest = -1;
        let distance = Infinity;
        for (const [index, probe] of this.probes.entries()) {
            const candidateDistance = Vec3.squaredDistance(probe.position, position);
            if (!(candidateDistance < distance)) continue;
            if (cooperative) yield;
            if (query(index, position)) {
                nearest = index;
                distance = candidateDistance;
            }
        }
        return nearest >= 0 ? { indices: [nearest], weights: [1] } : null;
    }

    /** @engineInternal Evaluates previously selected receiver weights against current runtime SH. */
    public getVisibleRuntimeSHCoefficients (sample: RuntimeProbeWeights | null, coefficients: Vec3[]): boolean {
        const runtime = this._runtimeCoefficients;
        if (!runtime || !sample || !sample.indices.length) return false;

        const { indices, weights } = sample;
        const length = SH.getBasisCount();
        for (let i = 0; i < length; ++i) {
            let x = 0;
            let y = 0;
            let z = 0;
            for (let j = 0; j < indices.length; ++j) {
                const coefficient = runtime[indices[j]][i];
                const weight = weights[j];
                x += coefficient.x * weight;
                y += coefficient.y * weight;
                z += coefficient.z * weight;
            }
            (coefficients[i] ??= new Vec3()).set(x, y, z);
        }
        return true;
    }

    /** @engineInternal Reusable tetrahedron weights for unfiltered surface samples. */
    public getRuntimeInterpolationSample (tetIndex: number, weights: Readonly<Vec4>): RuntimeProbeWeights | null {
        const tetrahedron = this.tetrahedrons[tetIndex];
        if (!tetrahedron) return null;
        const indices = [tetrahedron.vertex0, tetrahedron.vertex1, tetrahedron.vertex2];
        const values = [weights.x, weights.y, weights.z];
        if (tetrahedron.vertex3 >= 0) {
            indices.push(tetrahedron.vertex3);
            values.push(weights.w);
        }
        return { indices, weights: values };
    }
}
