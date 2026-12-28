/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

import { USE_RUNTIME_PROBES } from 'internal:constants';
import { ccclass, serializable, type } from 'cc.decorator';
import { Vertex, Tetrahedron, Delaunay } from './delaunay';
import { PolynomialSolver } from './polynomial-solver';
import { LightProbeInfo } from '../../scene-graph/scene-globals';
import { Vec3, Vec4, cclegacy, clamp01, EPSILON } from '../../core';
import { SH } from './sh';
import { finishProbeVisibilityWork } from '../visibility/probe-visibility';
import type { RuntimeProbeVisibility, RuntimeProbeWeights } from '../visibility/probe-visibility';
import type { BakedReceiverVisibility, ReceiverVisibilityShape } from '../cache/receiver/receiver-visibility-cache';
import type { LocalReceiverLighting, ProbeLocalReceivers } from './receivers/local-receivers';
import type { NeuralPointShadow } from './runtime/point-shadow';

const _v1 = new Vec3(0.0, 0.0, 0.0);
const _v2 = new Vec3(0.0, 0.0, 0.0);
const _normal = new Vec3(0.0, 0.0, 0.0);
const _edgeP0 = new Vec3(0.0, 0.0, 0.0);
const _edgeP1 = new Vec3(0.0, 0.0, 0.0);
const _edgeP2 = new Vec3(0.0, 0.0, 0.0);
const _crossP12 = new Vec3(0.0, 0.0, 0.0);
const _crossP20 = new Vec3(0.0, 0.0, 0.0);

const _normal2 = new Vec3(0.0, 0.0, 0.0);
const _edge1 = new Vec3(0.0, 0.0, 0.0);
const _edge2 = new Vec3(0.0, 0.0, 0.0);
const _v = new Vec3(0.0, 0.0, 0.0);
const _vp0 = new Vec3(0.0, 0.0, 0.0);
const _vp1 = new Vec3(0.0, 0.0, 0.0);
const _vp2 = new Vec3(0.0, 0.0, 0.0);
const _hullWeights = /* @__PURE__ */ new Vec3();
const _hullPoint = /* @__PURE__ */ new Vec3();
const _edge = /* @__PURE__ */ new Vec3();
const _edgeToPoint = /* @__PURE__ */ new Vec3();
const _pointOnEdge = /* @__PURE__ */ new Vec3();

function runtimeProbesDisabled (): never {
    throw new Error('Enable geometry-probes or neural-probes to use runtime probe data.');
}

@ccclass('cc.LightProbesData')
export class LightProbesData {
    /** @engineInternal Opts static receivers into shared, shader-side SH interpolation. */
    public useSharedReceiverSH = false;

    private declare _runtimeCoefficients: Vec3[][] | null;
    private declare _runtimeVisibility: RuntimeProbeVisibility | null;
    private declare _runtimeMovableVisibility: RuntimeProbeVisibility | null;
    private declare _runtimeLocalReceivers: ProbeLocalReceivers | null;
    private declare _runtimePlanarReceivers: ProbeLocalReceivers | null;
    private declare _runtimeCoarsePlanarReceivers: ProbeLocalReceivers | null;
    /** @engineInternal Shared static geometry shadow for the active point light. */
    public runtimePointShadow: NeuralPointShadow | null = null;
    private _runtimeVisibilityRevision = 0;
    private _revision = 0;

    constructor () {
        // Baked-only projects never allocate per-field visibility or receiver state.
        if (USE_RUNTIME_PROBES) {
            this._runtimeCoefficients = null;
            this._runtimeVisibility = null;
            this._runtimeMovableVisibility = null;
            this._runtimeLocalReceivers = null;
            this._runtimePlanarReceivers = null;
            this._runtimeCoarsePlanarReceivers = null;
            this.receiverCacheStats = { hits: 0, misses: 0, pending: 0 };
        }
    }

    // A guard inside a generator survives transpilation as one state of a switch.
    // Guard the generators themselves so a baked-only build drops the state machines.
    private static readonly _visibilitySteps = USE_RUNTIME_PROBES ? {
        * blockers (
            field: LightProbesData,
            origin: Readonly<Vec3>,
            edgeU: Readonly<Vec3>,
            edgeV: Readonly<Vec3>,
            maxSegments: number,
        ): Generator<void, readonly number[], undefined> {
            const work = field._runtimeMovableVisibility?.getSurfaceBlockerSteps?.(origin, edgeU, edgeV, maxSegments);
            return work ? (yield* work) ?? [] : field.getRuntimeSurfaceBlockers(origin, edgeU, edgeV, maxSegments);
        },

        * mask (
            field: LightProbesData,
            origin: Readonly<Vec3>,
            edgeU: Readonly<Vec3>,
            edgeV: Readonly<Vec3>,
            probeIndex: number,
            resolution: 32 | 64,
        ): Generator<void, Uint32Array | null, undefined> {
            const work = field._runtimeMovableVisibility?.getSurfaceProbeMaskSteps?.(origin, edgeU, edgeV, probeIndex, resolution);
            return work ? yield* work : field.getRuntimeSurfaceProbeMask(origin, edgeU, edgeV, probeIndex, resolution);
        },

        * weights (
            field: LightProbesData,
            position: Readonly<Vec3>,
            tetIndex: number,
            weights: Readonly<Vec4>,
            movable: boolean,
            cooperative: boolean,
        ): Generator<void, RuntimeProbeWeights | null, undefined> {
            const query = field._runtimeVisibility ?? (movable ? field._runtimeMovableVisibility : null);
            // Positions and visibility remain valid even while the runtime SH field is empty.
            if (!query) return null;

            const tetrahedron = field._tetrahedrons[tetIndex];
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
            for (const [index, probe] of field._probes.entries()) {
                const candidateDistance = Vec3.squaredDistance(probe.position, position);
                if (!(candidateDistance < distance)) continue;
                if (cooperative) yield;
                if (query(index, position)) {
                    nearest = index;
                    distance = candidateDistance;
                }
            }
            return nearest >= 0 ? { indices: [nearest], weights: [1] } : null;
        },
    } : null;

    public get probes (): Vertex[] {
        return this._probes;
    }

    public get tetrahedrons (): Tetrahedron[] {
        return this._tetrahedrons;
    }

    /** Changes when the probe topology or runtime coefficients are updated. */
    public get revision (): number {
        return this._revision;
    }

    /** @engineInternal Whether a runtime coefficient set is ready to sample. */
    public get hasRuntimeCoefficients (): boolean {
        return USE_RUNTIME_PROBES && this._runtimeCoefficients !== null;
    }

    /** @engineInternal Whether the runtime probe field supplies receiver visibility. */
    public get hasRuntimeVisibility (): boolean {
        return USE_RUNTIME_PROBES && this._runtimeVisibility !== null;
    }

    /** @engineInternal Whether the field supplies automatic visibility for movable receivers. */
    public get hasRuntimeMovableVisibility (): boolean {
        return USE_RUNTIME_PROBES && this._runtimeMovableVisibility !== null;
    }

    /** @engineInternal Geometry-guided fields already reconstruct the incoming light on sparse planes. */
    public get hasRuntimePlanarReceivers (): boolean {
        return USE_RUNTIME_PROBES && !!(this._runtimePlanarReceivers || this._runtimeCoarsePlanarReceivers);
    }

    /** @engineInternal Precompiled receivers use the exact automatic query without a separate depth override. */
    public get hasBakedReceiverVisibility (): boolean {
        return USE_RUNTIME_PROBES && !this._runtimeVisibility && !!this._runtimeMovableVisibility?.readBakedReceiver;
    }

    /** @engineInternal Lookup counts for this visibility revision, independent of the Worker path cache. */
    public declare readonly receiverCacheStats: { hits: number; misses: number; pending: number };

    public getBakedReceiverVisibility (shape: ReceiverVisibilityShape): BakedReceiverVisibility | undefined {
        if (!USE_RUNTIME_PROBES) return undefined;
        const record = this.hasBakedReceiverVisibility ? this._runtimeMovableVisibility?.readBakedReceiver?.(shape, this._tetrahedrons) : undefined;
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
        if (!USE_RUNTIME_PROBES) return true;
        const query = this._runtimeVisibility ?? this._runtimeMovableVisibility;
        return !query || query(index, this._probes[neighbor].position);
    }

    /** @engineInternal Used only while caching receiver support for a new static layout. */
    public getRuntimeProbeEnclosure (index: number, radius: number): number {
        if (!USE_RUNTIME_PROBES) return 0;
        const query = this._runtimeVisibility ?? this._runtimeMovableVisibility;
        return query?.enclosedFraction?.(index, radius) ?? 0;
    }

    /** @engineInternal Optional local surface solve for static box receivers. */
    public setRuntimeLocalReceivers (receivers: ProbeLocalReceivers | null): void {
        if (USE_RUNTIME_PROBES) this._runtimeLocalReceivers = receivers;
    }

    /** @engineInternal Enlists six outward face samples without changing the model's trained probe layout. */
    public registerLocalBoxReceiver (points: readonly Readonly<Vec3>[]): LocalReceiverLighting | null {
        if (!USE_RUNTIME_PROBES) return null;
        return this._runtimeLocalReceivers?.register(points) ?? null;
    }

    /** @engineInternal Optional geometry transport on static planes. */
    public setRuntimePlanarReceivers (receivers: ProbeLocalReceivers | null): void {
        if (USE_RUNTIME_PROBES) this._runtimePlanarReceivers = receivers;
    }

    /** @engineInternal Enlists the samples of a receiving plane in the local diffuse solve. */
    public registerLocalPlaneReceiver (points: readonly Readonly<Vec3>[], normal: Readonly<Vec3>): LocalReceiverLighting | null {
        if (!USE_RUNTIME_PROBES) return null;
        return this._runtimePlanarReceivers?.register(points, normal) ?? null;
    }

    /** @engineInternal Geometry transport for static surfaces outside the detailed solve budget. */
    public setRuntimeCoarsePlaneReceivers (receivers: ProbeLocalReceivers | null): void {
        if (USE_RUNTIME_PROBES) this._runtimeCoarsePlanarReceivers = receivers;
    }

    /** @engineInternal Enlists the corners and center of a static plane for its coarse diffuse result. */
    public registerCoarsePlaneReceiver (
        points: readonly Readonly<Vec3>[],
        normal: Readonly<Vec3>,
        weights?: readonly (RuntimeProbeWeights | null)[],
    ): LocalReceiverLighting | null {
        if (!USE_RUNTIME_PROBES) return null;
        return this._runtimeCoarsePlanarReceivers?.register(points, normal, weights) ?? null;
    }

    /** @engineInternal Installs a query for the current probe positions. */
    public setRuntimeVisibility (query: RuntimeProbeVisibility | null): void {
        if (!USE_RUNTIME_PROBES || query === this._runtimeVisibility) return;
        this._runtimeVisibility = query;
        this.receiverCacheStats.hits = this.receiverCacheStats.misses = 0;
        ++this._runtimeVisibilityRevision;
        ++this._revision;
    }

    /** @engineInternal Installs automatic visibility for movable receivers at this probe layout. */
    public setRuntimeMovableVisibility (query: RuntimeProbeVisibility | null): void {
        if (!USE_RUNTIME_PROBES || query === this._runtimeMovableVisibility) return;
        this._runtimeMovableVisibility = query;
        this.receiverCacheStats.hits = this.receiverCacheStats.misses = 0;
        ++this._runtimeVisibilityRevision;
        ++this._revision;
    }

    /** @engineInternal Geometry cuts between SH samples on a static plane. */
    public getRuntimeSurfaceBlockers (origin: Readonly<Vec3>, edgeU: Readonly<Vec3>, edgeV: Readonly<Vec3>, maxSegments: number): readonly number[] {
        if (!USE_RUNTIME_PROBES) return [];
        return this._runtimeMovableVisibility?.getSurfaceBlockers?.(origin, edgeU, edgeV, maxSegments) ?? [];
    }

    /** @engineInternal Same signed geometry, cooperatively prepared for a game frame budget. */
    public getRuntimeSurfaceBlockerSteps (
        origin: Readonly<Vec3>,
        edgeU: Readonly<Vec3>,
        edgeV: Readonly<Vec3>,
        maxSegments: number,
    ): Generator<void, readonly number[], undefined> {
        if (!USE_RUNTIME_PROBES) runtimeProbesDisabled();
        return LightProbesData._visibilitySteps!.blockers(this, origin, edgeU, edgeV, maxSegments);
    }

    /** @engineInternal Visibility of one probe at the receiver's fragment locations. */
    public getRuntimeSurfaceProbeMask (
        origin: Readonly<Vec3>,
        edgeU: Readonly<Vec3>,
        edgeV: Readonly<Vec3>,
        probeIndex: number,
        resolution: 32 | 64 = 32,
    ): Uint32Array | null {
        if (!USE_RUNTIME_PROBES) return null;
        return this._runtimeMovableVisibility?.getSurfaceProbeMask?.(origin, edgeU, edgeV, probeIndex, resolution) ?? null;
    }

    /** @engineInternal Same exact mask produced in bounded geometry batches. */
    public getRuntimeSurfaceProbeMaskSteps (
        origin: Readonly<Vec3>,
        edgeU: Readonly<Vec3>,
        edgeV: Readonly<Vec3>,
        probeIndex: number,
        resolution: 32 | 64,
    ): Generator<void, Uint32Array | null, undefined> {
        if (!USE_RUNTIME_PROBES) runtimeProbesDisabled();
        return LightProbesData._visibilitySteps!.mask(this, origin, edgeU, edgeV, probeIndex, resolution);
    }

    /**
     * @experimental
     * @en Replaces the runtime irradiance SH coefficients. The array stores each probe's
     * nine coefficients in basis order, with linear R, G and B for each basis. Passing null
     * restores the serialized coefficients. The input is copied before returning.
     * @zh 更新运行时的辐照度球谐系数。每个探针按球谐基函数顺序存放九组线性 RGB。
     * 传入 null 可恢复序列化系数。函数返回前会复制输入数据。
     */
    public setRuntimeCoefficients (data: Float32Array | null): void {
        if (!USE_RUNTIME_PROBES) runtimeProbesDisabled();
        if (data === null) {
            if (this._runtimeCoefficients !== null) {
                this._runtimeCoefficients = null;
                ++this._revision;
            }
            return;
        }

        const basisCount = SH.getBasisCount();
        if (data.length !== this._probes.length * basisCount * 3 || !data.every(Number.isFinite)) {
            throw new RangeError('Expected nine finite RGB coefficients for each light probe.');
        }

        const runtime = this._runtimeCoefficients ?? this._probes.map(() => Array.from({ length: basisCount }, () => new Vec3()));
        let offset = 0;
        for (const coefficients of runtime) {
            for (const coefficient of coefficients) {
                coefficient.set(data[offset], data[offset + 1], data[offset + 2]);
                offset += 3;
            }
        }
        this._runtimeCoefficients = runtime;
        ++this._revision;
    }

    /** @engineInternal Replaces the indexed probe blocks of an installed runtime field. */
    public updateRuntimeCoefficients (data: Float32Array, indices: readonly number[]): void {
        if (!USE_RUNTIME_PROBES) return;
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

    public empty (): boolean {
        return this._probes.length === 0 || this._tetrahedrons.length === 0;
    }

    public reset (): void {
        this._probes.length = 0;
        this._tetrahedrons.length = 0;
        if (USE_RUNTIME_PROBES) {
            this._runtimeCoefficients = null;
            this.setRuntimeVisibility(null);
            this.setRuntimeMovableVisibility(null);
        }
        ++this._revision;
    }

    public updateProbes (points: Vec3[]): void {
        if (USE_RUNTIME_PROBES) {
            this._runtimeCoefficients = null;
            this.setRuntimeVisibility(null);
            this.setRuntimeMovableVisibility(null);
        }
        ++this._revision;
        this._probes.length = points.length;

        const pointCount = this._probes.length;
        for (let i = 0; i < pointCount; i++) {
            let probe = this._probes[i];
            if (!probe) {
                probe = new Vertex(points[i]);
                for (let j = 0; j < SH.getBasisCount(); j++) {
                    probe.coefficients[j] = Vec3.ZERO;
                }
                this._probes[i] = probe;
            } else {
                probe.position.set(points[i]);
            }
        }
    }

    public updateTetrahedrons (): void {
        const delaunay = new Delaunay(this._probes);
        this._tetrahedrons = delaunay.build();
        ++this._revision;
    }

    public getInterpolationSHCoefficients (tetIndex: number, weights: Vec4, coefficients: Vec3[]): boolean {
        const runtime = USE_RUNTIME_PROBES ? this._runtimeCoefficients : null;
        const tetrahedron = this._tetrahedrons[tetIndex];
        if (!tetrahedron || (!runtime && !this.hasCoefficients())) {
            return false;
        }

        const length = SH.getBasisCount();
        const c0 = runtime?.[tetrahedron.vertex0] ?? this._probes[tetrahedron.vertex0].coefficients;
        const c1 = runtime?.[tetrahedron.vertex1] ?? this._probes[tetrahedron.vertex1].coefficients;
        const c2 = runtime?.[tetrahedron.vertex2] ?? this._probes[tetrahedron.vertex2].coefficients;

        if (tetrahedron.vertex3 >= 0) {
            const c3 = runtime?.[tetrahedron.vertex3] ?? this._probes[tetrahedron.vertex3].coefficients;

            for (let i = 0; i < length; i++) {
                coefficients[i] = new Vec3(0.0, 0.0, 0.0);
                Vec3.scaleAndAdd(coefficients[i], coefficients[i], c0[i], weights.x);
                Vec3.scaleAndAdd(coefficients[i], coefficients[i], c1[i], weights.y);
                Vec3.scaleAndAdd(coefficients[i], coefficients[i], c2[i], weights.z);
                Vec3.scaleAndAdd(coefficients[i], coefficients[i], c3[i], weights.w);
            }
        } else {
            for (let i = 0; i < length; i++) {
                coefficients[i] = new Vec3(0.0, 0.0, 0.0);
                Vec3.scaleAndAdd(coefficients[i], coefficients[i], c0[i], weights.x);
                Vec3.scaleAndAdd(coefficients[i], coefficients[i], c1[i], weights.y);
                Vec3.scaleAndAdd(coefficients[i], coefficients[i], c2[i], weights.z);
            }
        }

        return true;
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
        if (!USE_RUNTIME_PROBES) return null;
        return finishProbeVisibilityWork(this.getVisibleRuntimeProbeWeightSteps(position, tetIndex, weights, movable, false));
    }

    /** @engineInternal Yield between exact visibility rays, including the nearest-donor search. */
    public getVisibleRuntimeProbeWeightSteps (
        position: Readonly<Vec3>,
        tetIndex: number,
        weights: Readonly<Vec4>,
        movable: boolean,
        cooperative = true,
    ): Generator<void, RuntimeProbeWeights | null, undefined> {
        if (!USE_RUNTIME_PROBES) runtimeProbesDisabled();
        return LightProbesData._visibilitySteps!.weights(this, position, tetIndex, weights, movable, cooperative);
    }

    /** @engineInternal Evaluates previously selected receiver weights against current runtime SH. */
    public getVisibleRuntimeSHCoefficients (sample: RuntimeProbeWeights | null, coefficients: Vec3[]): boolean {
        if (!USE_RUNTIME_PROBES) return false;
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
        if (!USE_RUNTIME_PROBES) return null;
        const tetrahedron = this._tetrahedrons[tetIndex];
        if (!tetrahedron) return null;
        const indices = [tetrahedron.vertex0, tetrahedron.vertex1, tetrahedron.vertex2];
        const values = [weights.x, weights.y, weights.z];
        if (tetrahedron.vertex3 >= 0) {
            indices.push(tetrahedron.vertex3);
            values.push(weights.w);
        }
        return { indices, weights: values };
    }

    public getInterpolationWeights (position: Vec3, tetIndex: number, weights: Vec4): number {
        const tetrahedronCount = this._tetrahedrons.length;
        const runtime = USE_RUNTIME_PROBES && this.hasRuntimeCoefficients;
        if (tetIndex < 0 || tetIndex >= tetrahedronCount) {
            tetIndex = 0;
        }

        let lastIndex = -1;
        let nextIndex = -1;

        for (let i = 0; i < tetrahedronCount; i++) {
            const tetrahedron = this._tetrahedrons[tetIndex];
            // Runtime lighting must stay inside the range of its source probes. Outer
            // cells in the baked lookup extend the hull using extrapolated normals.
            if (runtime && (!tetrahedron || tetrahedron.vertex3 < 0)) break;
            this.getBarycentricCoord(position, tetrahedron, weights);
            const inside = runtime
                ? LightProbesData.normalizeInteriorWeights(weights)
                : weights.x >= 0.0 && weights.y >= 0.0 && weights.z >= 0.0 && weights.w >= 0.0;
            if (inside) return tetIndex;

            if (weights.x < weights.y && weights.x < weights.z && weights.x < weights.w) {
                nextIndex = tetrahedron.neighbours[0];
            } else if (weights.y < weights.z && weights.y < weights.w) {
                nextIndex = tetrahedron.neighbours[1];
            } else if (weights.z < weights.w) {
                nextIndex = tetrahedron.neighbours[2];
            } else {
                nextIndex = tetrahedron.neighbours[3];
            }

            // return directly due to numerical precision error
            if (lastIndex === nextIndex) {
                break;
            }

            lastIndex = tetIndex;
            tetIndex = nextIndex;
        }

        if (!runtime) return tetIndex;

        // A numerically ambiguous neighbor walk can stop before it reaches a valid
        // interior cell. Check the rest before treating the sample as outside.
        for (let i = 0; i < tetrahedronCount; ++i) {
            const tetrahedron = this._tetrahedrons[i];
            if (tetrahedron.vertex3 < 0) continue;
            this.getTetrahedronBarycentricCoord(position, tetrahedron, weights);
            if (LightProbesData.normalizeInteriorWeights(weights)) return i;
        }

        return this.getClosestHullWeights(position, weights);
    }

    private static normalizeInteriorWeights (weights: Vec4): boolean {
        if (!USE_RUNTIME_PROBES) return false;
        const { x, y, z, w } = weights;
        if (!(Math.min(x, y, z, w) >= -EPSILON && Math.max(x, y, z, w) <= 1 + EPSILON)) return false;
        weights.set(clamp01(x), clamp01(y), clamp01(z), clamp01(w));
        weights.multiplyScalar(1 / (weights.x + weights.y + weights.z + weights.w));
        return true;
    }

    private getClosestHullWeights (position: Vec3, weights: Vec4): number {
        if (!USE_RUNTIME_PROBES) return -1;
        let closest = -1;
        let distance = Infinity;
        for (const [index, cell] of this._tetrahedrons.entries()) {
            if (cell.vertex3 >= 0) continue;
            const p0 = this._probes[cell.vertex0].position;
            const p1 = this._probes[cell.vertex1].position;
            const p2 = this._probes[cell.vertex2].position;
            LightProbesData.projectToHullTriangle(p0, p1, p2, position);
            const candidateDistance = Vec3.squaredDistance(position, _hullPoint);
            if (candidateDistance < distance) {
                closest = index;
                distance = candidateDistance;
                weights.set(_hullWeights.x, _hullWeights.y, _hullWeights.z, 0);
            }
        }
        return closest;
    }

    private static projectToHullTriangle (p0: Vec3, p1: Vec3, p2: Vec3, position: Vec3): void {
        if (!USE_RUNTIME_PROBES) return;
        const planar = this.getTriangleBarycentricCoord(p0, p1, p2, position);
        if (Math.min(planar.x, planar.y, planar.z) >= 0 && planar.lengthSqr() > 0) {
            _hullWeights.set(planar);
            Vec3.multiplyScalar(_hullPoint, p0, planar.x);
            Vec3.scaleAndAdd(_hullPoint, _hullPoint, p1, planar.y);
            Vec3.scaleAndAdd(_hullPoint, _hullPoint, p2, planar.z);
            return;
        }

        // Outside the triangular face, the closest point lies on an edge (or vertex).
        const vertices = [p0, p1, p2];
        let distance = Infinity;
        for (let i = 0; i < 3; ++i) {
            const j = (i + 1) % 3;
            const from = vertices[i];
            const to = vertices[j];
            Vec3.subtract(_edge, to, from);
            Vec3.subtract(_edgeToPoint, position, from);
            const lengthSquared = _edge.lengthSqr();
            const t = lengthSquared > 0 ? clamp01(Vec3.dot(_edgeToPoint, _edge) / lengthSquared) : 0;
            Vec3.lerp(_pointOnEdge, from, to, t);
            const candidateDistance = Vec3.squaredDistance(position, _pointOnEdge);
            if (candidateDistance < distance) {
                distance = candidateDistance;
                _hullPoint.set(_pointOnEdge);
                const edgeWeights = [0, 0, 0];
                edgeWeights[i] = 1 - t;
                edgeWeights[j] = t;
                _hullWeights.set(edgeWeights[0], edgeWeights[1], edgeWeights[2]);
            }
        }
    }

    public hasCoefficients (): boolean {
        return !this.empty() && this._probes[0].coefficients.length !== 0;
    }

    private static getTriangleBarycentricCoord (p0: Vec3, p1: Vec3, p2: Vec3, position: Vec3): Vec3 {
        Vec3.subtract(_v1, p1, p0);
        Vec3.subtract(_v2, p2, p0);
        Vec3.cross(_normal, _v1, _v2);

        if (_normal.lengthSqr() <= EPSILON) {
            return new Vec3(0.0, 0.0, 0.0);
        }

        const n = _normal.clone();
        n.normalize();
        const area012Inv = 1.0 / n.dot(_normal);

        Vec3.subtract(_edgeP0, p0, position);
        Vec3.subtract(_edgeP1, p1, position);
        Vec3.subtract(_edgeP2, p2, position);

        Vec3.cross(_crossP12, _edgeP1, _edgeP2);
        const areaP12 = n.dot(_crossP12);
        const alpha = areaP12 * area012Inv;

        Vec3.cross(_crossP20, _edgeP2, _edgeP0);
        const areaP20 = n.dot(_crossP20);
        const beta = areaP20 * area012Inv;

        return new Vec3(alpha, beta, 1.0 - alpha - beta);
    }

    private getBarycentricCoord (position: Vec3, tetrahedron: Tetrahedron, weights: Vec4): void {
        if (tetrahedron.vertex3 >= 0) {
            this.getTetrahedronBarycentricCoord(position, tetrahedron, weights);
        } else {
            this.getOuterCellBarycentricCoord(position, tetrahedron, weights);
        }
    }

    private getTetrahedronBarycentricCoord (position: Vec3, tetrahedron: Tetrahedron, weights: Vec4): void {
        const result = new Vec3(0.0, 0.0, 0.0);
        Vec3.subtract(result, position, this._probes[tetrahedron.vertex3].position);
        Vec3.transformMat3(result, result, tetrahedron.matrix);

        weights.set(result.x, result.y, result.z, 1.0 - result.x - result.y - result.z);
    }

    private getOuterCellBarycentricCoord (position: Vec3, tetrahedron: Tetrahedron, weights: Vec4): void {
        const p0 = this._probes[tetrahedron.vertex0].position;
        const p1 = this._probes[tetrahedron.vertex1].position;
        const p2 = this._probes[tetrahedron.vertex2].position;

        Vec3.subtract(_edge1, p1, p0);
        Vec3.subtract(_edge2, p2, p0);
        Vec3.cross(_normal2, _edge1, _edge2);
        Vec3.subtract(_v, position, p0);

        let t = Vec3.dot(_v, _normal2);
        if (t < 0.0) {
            // test tetrahedron in next iterator
            weights.set(0.0, 0.0, 0.0, -1.0);
            return;
        }

        const coefficients = new Vec3(0.0, 0.0, 0.0);
        Vec3.transformMat3(coefficients, position, tetrahedron.matrix);
        Vec3.add(coefficients, coefficients, tetrahedron.offset);

        if (tetrahedron.vertex3 === -1) {
            t = PolynomialSolver.getCubicUniqueRoot(coefficients.x, coefficients.y, coefficients.z);
        } else {
            t = PolynomialSolver.getQuadraticUniqueRoot(coefficients.x, coefficients.y, coefficients.z);
        }

        Vec3.scaleAndAdd(_vp0, p0, this._probes[tetrahedron.vertex0].normal, t);
        Vec3.scaleAndAdd(_vp1, p1, this._probes[tetrahedron.vertex1].normal, t);
        Vec3.scaleAndAdd(_vp2, p2, this._probes[tetrahedron.vertex2].normal, t);
        const result = LightProbesData.getTriangleBarycentricCoord(_vp0, _vp1, _vp2, position);

        weights.set(result.x, result.y, result.z, 0.0);
    }

    @serializable
    @type([Vertex])
    private _probes: Vertex[] = [];
    @serializable
    @type([Tetrahedron])
    private _tetrahedrons: Tetrahedron[] = [];
}
cclegacy.internal.LightProbesData = LightProbesData;

/**
 * @en light probe data
 * @zh 光照探针数据
 */
export class LightProbes {
    /**
     * @en GI multiplier
     * @zh GI乘数
     */
    set giScale (val: number) {
        this._giScale = val;
    }
    get giScale (): number {
        return this._giScale;
    }

    /**
      * @en GI sample counts
      * @zh GI 采样数量
      */
    set giSamples (val: number) {
        this._giSamples = val;
    }
    get giSamples (): number {
        return this._giSamples;
    }

    /**
      * @en light bounces
      * @zh 光照反弹次数
      */
    set bounces (val: number) {
        this._bounces = val;
    }
    get bounces (): number {
        return this._bounces;
    }

    /**
     * @en Reduce ringing of light probe
     * @zh 减少光照探针的振铃效果
     */
    set reduceRinging (val: number) {
        this._reduceRinging = val;
    }
    get reduceRinging (): number {
        return this._reduceRinging;
    }

    /**
     * @en Whether to show light probe
     * @zh 是否显示光照探针
     */
    set showProbe (val: boolean) {
        this._showProbe = val;
    }
    get showProbe (): boolean {
        return this._showProbe;
    }

    /**
     * @en Whether to show light probe's connection
     * @zh 是否显示光照探针连线
     */
    set showWireframe (val: boolean) {
        this._showWireframe = val;
    }
    get showWireframe (): boolean {
        return this._showWireframe;
    }

    /**
     * @en Whether to show light probe's convex
     * @zh 是否显示光照探针凸包
     */
    set showConvex (val: boolean) {
        this._showConvex = val;
    }
    get showConvex (): boolean {
        return this._showConvex;
    }

    /**
     * @en light probe's vertex and tetrahedron data
     * @zh 光照探针顶点及四面体数据
     */
    set data (val: LightProbesData | null) {
        this._data = val;
    }
    get data (): LightProbesData | null {
        return this._data;
    }

    /**
     * @en The value of all light probe sphere display size
     * @zh 光照探针全局显示大小
     */
    set lightProbeSphereVolume (val: number) {
        this._lightProbeSphereVolume = val;
    }
    get lightProbeSphereVolume (): number {
        return this._lightProbeSphereVolume;
    }

    protected _giScale = 1.0;
    protected _giSamples = 1024;
    protected _bounces = 2;
    protected _reduceRinging = 0.0;
    protected _showProbe = true;
    protected _showWireframe = true;
    protected _showConvex = false;
    protected _data: LightProbesData | null = null;
    protected _lightProbeSphereVolume = 1.0;

    public initialize (info: LightProbeInfo): void {
        this._giScale = info.giScale;
        this._giSamples = info.giSamples;
        this._bounces = info.bounces;
        this._reduceRinging = info.reduceRinging;
        this._showProbe = info.showProbe;
        this._showWireframe = info.showWireframe;
        this._showConvex = info.showConvex;
        this._data = info.data;
        this._lightProbeSphereVolume = info.lightProbeSphereVolume;
    }

    public empty (): boolean {
        if (!this._data) {
            return true;
        }

        return this._data.empty();
    }
}
cclegacy.internal.LightProbes = LightProbes;
