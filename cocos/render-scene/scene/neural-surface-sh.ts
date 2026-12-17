import { EDITOR_NOT_IN_PREVIEW, MINIGAME, PREVIEW } from 'internal:constants';
import { cclegacy, geometry, Mat4, Vec3, Vec4, warn } from '../../core';
import { API, BufferInfo, BufferUsageBit, MemoryUsageBit } from '../../gfx';
import type { Buffer, Device } from '../../gfx';
import type { WebGPUBuffer } from '../../gfx/webgpu/webgpu-buffer';
import type { WebGPUDevice } from '../../gfx/webgpu/webgpu-device';
import type { LightProbesData } from '../../gi/light-probe/light-probe';
import type { LocalReceiverLighting } from '../../gi/light-probe/neural/local-receivers';
import { finishProbeVisibilityWork, limitProbeExtrapolation, surfaceProbeBandwidthLoss } from '../../gi/light-probe/neural/probe-visibility';
import type { RuntimeProbeWeights } from '../../gi/light-probe/neural/probe-visibility';
import type { BakedReceiverVisibility } from '../../gi/light-probe/neural/receiver-visibility-cache';
import type { RuntimeProbeGPUReceiverRange } from '../../gi/light-probe/neural/runtime-gpu-coefficients';
import { SH } from '../../gi/light-probe/sh';
import { HAS_NEURAL_VOLUME_SH_LAYOUT, UBONeuralSurfaceSH, UBONeuralVolumeSH, UBOSHEnum } from '../../rendering/define';
import type { NeuralBoxSamples } from './neural-box-sh';

const axes = ['x', 'y', 'z'] as const;
const planeTolerance = 0.0001;
const receiverBias = 0.035;
const gridSize = UBONeuralSurfaceSH.GRID_SIZE;
// Shared planes reuse the per-receiver coefficient array for static data.
// One vec4 of corner weights per donor, then packed donor IDs, then one count per cell.
const gridCellWidth = gridSize - 1;
const maxCellDonors = 16;
const sharedCellIdsOffset = gridCellWidth ** 2 * maxCellDonors * 4;
const sharedCellCountsOffset = sharedCellIdsOffset + gridCellWidth ** 2 * maxCellDonors;
// Static blocker lists occupy vec4 slots 183..257 of the existing 336-slot plane buffer.
const sharedBlockerCountsOffset = sharedCellCountsOffset + Math.ceil(gridCellWidth ** 2 / 4) * 4;
const sharedBlockerIdsOffset = sharedBlockerCountsOffset + Math.ceil(gridCellWidth ** 2 / 4) * 4;
const largeSurfaceExtent = 5;
const inversePi = 1 / Math.PI;
const coarseSampleUV = [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.5]] as const;
const segmentEpsilon = 1e-5;

// Match the four clamped rows and columns in SHSurfaceMaskFilter. A mixed
// halo keeps its mask slot, including blockers just across a cell boundary.
function sharedCellVisibility (masks: Uint32Array, resolution: number, slot: number, cell: number): number {
    const x = cell % gridCellWidth;
    const y = Math.floor(cell / gridCellWidth);
    const scale = resolution / gridCellWidth;
    const left = Math.max(0, Math.floor(x * scale - 0.5) - 1);
    const right = Math.min(resolution - 1, Math.floor((x + 1) * scale - 0.5) + 2);
    const bottom = Math.max(0, Math.floor(y * scale - 0.5) - 1);
    const top = Math.min(resolution - 1, Math.floor((y + 1) * scale - 0.5) + 2);
    const stride = resolution / 32;
    const start = UBONeuralSurfaceSH.PROBE_MASK_OFFSET + slot * resolution * stride;
    let blocked = false;
    let clear = false;
    for (let word = left >>> 5; word <= (right >>> 5); ++word) {
        const first = Math.max(0, left - word * 32);
        const last = Math.min(31, right - word * 32);
        const columns = (0xffffffff << first) & (0xffffffff >>> (31 - last));
        for (let row = bottom; row <= top; ++row) {
            const bits = masks[start + row * stride + word] & columns;
            blocked = blocked || bits !== 0;
            clear = clear || bits !== columns;
            if (blocked && clear) return slot + 1;
        }
    }
    return blocked ? -1 : 0;
}

// Receiver preparation and refresh do not require the optional shared UBO.
export const USE_PREVIEW_NEURAL_RECEIVER_BUDGET = PREVIEW && !EDITOR_NOT_IN_PREVIEW && !MINIGAME;
// Only the incremental receiver preparation path consumes precomputed visibility records.
export const USE_NEURAL_RECEIVER_BUDGET = USE_PREVIEW_NEURAL_RECEIVER_BUDGET || HAS_NEURAL_VOLUME_SH_LAYOUT;

interface PackedProbeCoefficients {
    revision: number;
    ringing: number;
    readonly values: Float32Array[];
    readonly ready: Uint8Array;
}

const packedProbeCoefficients = new WeakMap<LightProbesData, PackedProbeCoefficients>();
const surfaceCoefficients: Vec3[] = [];
const singleProbe = { indices: [0], weights: [1] };

function getPackedProbeCoefficients (data: LightProbesData, ringing: number): PackedProbeCoefficients {
    let cache = packedProbeCoefficients.get(data);
    if (!cache || cache.ready.length !== data.probes.length) {
        cache = { revision: data.revision, ringing, values: [], ready: new Uint8Array(data.probes.length) };
        packedProbeCoefficients.set(data, cache);
    } else if (cache.revision !== data.revision || cache.ringing !== ringing) {
        cache.revision = data.revision;
        cache.ringing = ringing;
        cache.ready.fill(0);
    }
    return cache;
}

function writePackedProbe (
    data: LightProbesData,
    sample: RuntimeProbeWeights,
    cache: PackedProbeCoefficients,
    target: Float32Array,
    offset: number,
): void {
    const index = sample.indices[0];
    if (!cache.ready[index]) {
        if (!data.getVisibleRuntimeSHCoefficients(sample, surfaceCoefficients)) {
            target.fill(0, offset, offset + UBOSHEnum.COUNT);
            return;
        }
        const values = cache.values[index] ??= new Float32Array(UBOSHEnum.COUNT);
        SH.reduceRinging(surfaceCoefficients, cache.ringing);
        SH.updateUBOData(values, 0, surfaceCoefficients);
        cache.ready[index] = 1;
    }
    target.set(cache.values[index], offset);
}

// A cut along the outer rim cannot separate two points on this plane. Keep its edge samples.
function interiorBlockers (segments: readonly number[]): readonly number[] {
    if (!segments.length) return segments;
    const cuts: number[] = [];
    for (let i = 0; i < segments.length; i += 4) {
        const x = segments[i];
        const y = segments[i + 1];
        const u = segments[i + 2];
        const v = segments[i + 3];
        if (Math.max(x, u) <= segmentEpsilon || Math.min(x, u) >= 1 - segmentEpsilon
            || Math.max(y, v) <= segmentEpsilon || Math.min(y, v) >= 1 - segmentEpsilon) continue;
        cuts.push(x, y, u, v);
    }
    return cuts;
}

function reachesCoarseSample (
    u: number,
    v: number,
    sample: readonly [number, number],
    blockers: readonly number[],
): boolean {
    const du = sample[0] - u;
    const dv = sample[1] - v;
    for (let i = 0; i < blockers.length; i += 4) {
        const edgeU = blockers[i + 2] - blockers[i];
        const edgeV = blockers[i + 3] - blockers[i + 1];
        const determinant = du * edgeV - dv * edgeU;
        if (Math.abs(determinant) < 1e-8) continue;
        const offsetU = blockers[i] - u;
        const offsetV = blockers[i + 1] - v;
        const along = (offsetU * edgeV - offsetV * edgeU) / determinant;
        const edge = (offsetU * dv - offsetV * du) / determinant;
        // A sample ending on a blocker is ambiguous, so do not import its energy across the edge.
        if (along > segmentEpsilon && along <= 1 + segmentEpsilon && edge >= -segmentEpsilon && edge <= 1 + segmentEpsilon) return false;
    }
    return true;
}

/** Reconstruct coarse irradiance on the same grid as detailed samples without borrowing through walls. */
function interpolateCoarsePlane (blockers: readonly number[]): Float32Array {
    const weights = new Float32Array(UBONeuralSurfaceSH.GRID_POINTS * coarseSampleUV.length);
    for (let row = 0; row < gridSize; ++row) {
        const v = row / (gridSize - 1);
        for (let column = 0; column < gridSize; ++column) {
            const u = column / (gridSize - 1);
            const offset = (row * gridSize + column) * coarseSampleUV.length;
            const du = Math.abs(u - 0.5);
            const dv = Math.abs(v - 0.5);
            // The center and the nearest edge define a triangle with continuous values on its shared sides.
            const alongVerticalEdge = du > dv;
            const edgeStart = alongVerticalEdge ? Number(u > 0.5) : 2 * Number(v > 0.5);
            const edgeEnd = edgeStart + (alongVerticalEdge ? 2 : 1);
            const center = 1 - 2 * Math.max(du, dv);
            const edgeFraction = alongVerticalEdge ? v : u;
            weights[offset + edgeStart] = 1 - edgeFraction - center * 0.5;
            weights[offset + edgeEnd] = edgeFraction - center * 0.5;
            weights[offset + 4] = center;
            const visible = coarseSampleUV.map((sample) => reachesCoarseSample(u, v, sample, blockers));
            let sum = 0;
            for (let i = 0; i < coarseSampleUV.length; ++i) {
                const weight = visible[i] ? Math.max(weights[offset + i], 0) : 0;
                weights[offset + i] = weight * weight * (3 - 2 * weight);
                sum += weights[offset + i];
            }
            if (sum <= segmentEpsilon) {
                for (const [i, [sampleU, sampleV]] of coarseSampleUV.entries()) {
                    if (!visible[i]) continue;
                    const weight = 1 / Math.max((sampleU - u) ** 2 + (sampleV - v) ** 2, segmentEpsilon);
                    weights[offset + i] = weight;
                    sum += weight;
                }
            }
            if (sum > segmentEpsilon) {
                for (let i = 0; i < coarseSampleUV.length; ++i) weights[offset + i] /= sum;
            }
        }
    }
    return weights;
}

export interface NeuralSurfacePlane {
    readonly center: Vec3;
    readonly halfExtents: Vec3;
    readonly normalAxis: number;
    readonly side: number;
}

/** Without a visibility field, only broad planes justify sampling beyond the model center. */
export function isLargeNeuralPlane (bounds: geometry.AABB, scale: Readonly<Vec3>): boolean {
    const h = bounds.halfExtents;
    return Math.min(h.x, h.y, h.z) < planeTolerance
        && 2 * Math.max(Math.abs(h.x * scale.x), Math.abs(h.y * scale.y), Math.abs(h.z * scale.z)) >= largeSurfaceExtent;
}

/** Use spatial sampling only for a plane whose vertices agree on the receiving side. */
export function getNeuralSurfacePlane (bounds: geometry.AABB, normals: ArrayLike<number>): NeuralSurfacePlane | null {
    const h = bounds.halfExtents;
    const thinAxis = axes.findIndex((axis) => h[axis] < planeTolerance);
    if (thinAxis < 0 || !normals.length || axes.some((axis, i) => i !== thinAxis && h[axis] < 0.001)) return null;

    const side = Math.sign(normals[thinAxis]);
    if (!side) return null;
    for (let i = 0; i < normals.length; i += 3) {
        if (!(normals[i + thinAxis] * side > 0.9)) return null;
    }
    return { center: bounds.center.clone(), halfExtents: h.clone(), normalAxis: thinAxis, side };
}

export interface NeuralSurfaceSamples {
    readonly points: Vec3[];
    readonly edgeU: Vec3;
    readonly edgeV: Vec3;
    readonly normal: Vec3;
    /** Rows of the world position to normalized plane transform, including the origin offset. */
    readonly projection: Float32Array;
}

/** Put shared-edge samples at the same world positions before applying the visibility bias. */
export function makeNeuralSurfaceSamples (plane: NeuralSurfacePlane, matrix: Mat4): NeuralSurfaceSamples | null {
    const { center, halfExtents, normalAxis, side } = plane;
    const x = axes[(normalAxis + 1) % 3];
    const y = axes[(normalAxis + 2) % 3];
    const localOrigin = center.clone();
    localOrigin[x] -= halfExtents[x];
    localOrigin[y] -= halfExtents[y];
    const localU = new Vec3();
    const localV = new Vec3();
    const localN = new Vec3();
    localU[x] = 2 * halfExtents[x];
    localV[y] = 2 * halfExtents[y];
    localN[axes[normalAxis]] = side;
    const origin = Vec3.transformMat4(new Vec3(), localOrigin, matrix);
    const edgeU = Vec3.transformMat4Normal(new Vec3(), localU, matrix);
    const edgeV = Vec3.transformMat4Normal(new Vec3(), localV, matrix);
    const sideDirection = Vec3.transformMat4Normal(new Vec3(), localN, matrix);

    const normal = Vec3.cross(new Vec3(), edgeU, edgeV);
    if (Vec3.lengthSqr(normal) < 1e-12 || !Vec3.lengthSqr(sideDirection)) return null;
    normal.normalize();
    if (Vec3.dot(normal, sideDirection) < 0) normal.multiplyScalar(-1);

    // The projected rows remain correct under sheared world transforms.
    const u = Vec3.cross(new Vec3(), edgeV, normal);
    const v = Vec3.cross(new Vec3(), normal, edgeU);
    u.multiplyScalar(1 / Vec3.dot(u, edgeU));
    v.multiplyScalar(1 / Vec3.dot(v, edgeV));
    const projection = new Float32Array([u.x, u.y, u.z, -Vec3.dot(u, origin), v.x, v.y, v.z, -Vec3.dot(v, origin)]);
    const sampleOrigin = Vec3.scaleAndAdd(new Vec3(), origin, normal, receiverBias);
    const points: Vec3[] = [];
    for (let row = 0; row < gridSize; ++row) {
        const rowOrigin = Vec3.scaleAndAdd(new Vec3(), sampleOrigin, edgeV, row / (gridSize - 1));
        for (let column = 0; column < gridSize; ++column) {
            points.push(Vec3.scaleAndAdd(new Vec3(), rowOrigin, edgeU, column / (gridSize - 1)));
        }
    }
    return { points, projection, edgeU, edgeV, normal };
}

/** Uploads a dedicated runtime probe UBO before scene draws are submitted. */
export function uploadRuntimeProbeSH (device: Device, buffer: Buffer, source: ArrayBuffer, size = source.byteLength): void {
    if (device.gfxAPI === API.WEBGPU) {
        const queue = (device as WebGPUDevice).nativeDevice?.queue;
        const target = (buffer as WebGPUBuffer).gpuBuffer;
        if (queue && target?.gpuBuffer && target.gpuOffset === 0 && size <= buffer.size && size % 4 === 0) {
            // Avoid a separate staging buffer and command submission for every receiver.
            queue.writeBuffer(target.gpuBuffer, 0, source, 0, size);
            return;
        }
    }
    buffer.update(source, size);
}

/** A volume owns one coefficient upload per revision, regardless of which solver produced its SH. */
export class SharedNeuralVolumeSH {
    private static readonly fields = new WeakMap<LightProbesData, WeakMap<Device, SharedNeuralVolumeSH>>();
    private readonly values = new Float32Array(UBONeuralVolumeSH.SIZE / Float32Array.BYTES_PER_ELEMENT);
    public readonly buffer: Buffer;
    private references = 0;
    private revision = -1;
    private ringing = -1;

    private constructor (public readonly data: LightProbesData, private readonly device: Device) {
        this.buffer = device.createBuffer(new BufferInfo(
            BufferUsageBit.UNIFORM | BufferUsageBit.TRANSFER_DST,
            MemoryUsageBit.DEVICE,
            UBONeuralVolumeSH.SIZE,
            UBONeuralVolumeSH.SIZE,
        ));
    }

    public static acquire (data: LightProbesData, device: Device): SharedNeuralVolumeSH {
        let devices = this.fields.get(data);
        if (!devices) {
            devices = new WeakMap();
            this.fields.set(data, devices);
        }
        let field = devices.get(device);
        if (!field) {
            field = new SharedNeuralVolumeSH(data, device);
            devices.set(device, field);
        }
        ++field.references;
        return field;
    }

    public update (ringing: number): void {
        const { data } = this;
        if (this.revision === data.revision && this.ringing === ringing) return;
        const packed = getPackedProbeCoefficients(data, ringing);
        this.values.fill(0);
        for (let index = 0; index < data.probes.length; ++index) {
            singleProbe.indices[0] = index;
            writePackedProbe(data, singleProbe, packed, this.values, index * UBOSHEnum.COUNT);
        }
        uploadRuntimeProbeSH(this.device, this.buffer, this.values.buffer as ArrayBuffer, data.probes.length * UBOSHEnum.SIZE);
        this.revision = data.revision;
        this.ringing = ringing;
    }

    public release (): void {
        if (--this.references > 0) return;
        SharedNeuralVolumeSH.fields.get(this.data)?.delete(this.device);
        this.buffer.destroy();
    }
}

// Bound to WebGL2 only. Buffer.update consumes this CPU staging array before returning.
let sharedReceiverStaging: Float32Array | undefined;

/** The geometry queries are rebuilt independently from the coefficient updates. */
export class NeuralSurfaceProbeSamples {
    public readonly buffer = new ArrayBuffer(UBONeuralSurfaceSH.SIZE);
    public readonly values = new Float32Array(this.buffer);
    public revision = -1;

    private readonly matrix: Mat4;
    private readonly topology: LightProbesData['tetrahedrons'];
    private readonly visibilityRevision: number;
    private readonly weights: (RuntimeProbeWeights | null)[] = [];
    private contributingProbes: RuntimeProbeWeights[] = [];
    private localReceiver: LocalReceiverLighting | null = null;
    private coarseReceiver: LocalReceiverLighting | null = null;
    private coarseWeights: Float32Array | null = null;
    private readonly isPlanar: boolean;
    private localRevision = -1;
    private coarseRevision = -1;
    private localRinging = -1;

    constructor (
        public readonly data: LightProbesData,
        matrix: Mat4,
        samples: NeuralSurfaceSamples | NeuralBoxSamples,
        deferred?: boolean,
        baked?: BakedReceiverVisibility,
    ) {
        this.matrix = matrix.clone();
        this.topology = data.tetrahedrons;
        this.visibilityRevision = data.runtimeVisibilityRevision;
        this.isPlanar = 'edgeU' in samples;
        if (!deferred) finishProbeVisibilityWork(this.prepare(samples, false, baked));
    }

    public static* prepareInSteps (
        data: LightProbesData,
        matrix: Mat4,
        samples: NeuralSurfaceSamples | NeuralBoxSamples,
        baked?: BakedReceiverVisibility,
    ): Generator<void, NeuralSurfaceProbeSamples, undefined> {
        const receiver = new NeuralSurfaceProbeSamples(data, matrix, samples, true);
        yield* receiver.prepare(samples, true, baked);
        return receiver;
    }

    private* prepare (
        samples: NeuralSurfaceSamples | NeuralBoxSamples,
        cooperative: boolean,
        baked?: BakedReceiverVisibility,
    ): Generator<void, void, undefined> {
        const data = this.data;
        this.values.set(samples.projection.subarray(0, 8));
        let blockers: readonly number[] = [];
        if ('edgeU' in samples) {
            const args = [samples.points[0], samples.edgeU, samples.edgeV, UBONeuralSurfaceSH.MAX_BLOCKERS] as const;
            const segments = baked?.blockers ?? (cooperative
                ? yield* data.getRuntimeSurfaceBlockerSteps(...args) : data.getRuntimeSurfaceBlockers(...args));
            blockers = interiorBlockers(segments);
            this.values[UBONeuralSurfaceSH.BLOCKER_COUNT_OFFSET] = blockers.length / 4;
            this.values.set(blockers, UBONeuralSurfaceSH.BLOCKERS_OFFSET);
        } else {
            this.values[UBONeuralSurfaceSH.BOX_MODE_OFFSET] = 1;
            this.values.set(samples.projection.subarray(8, 12), UBONeuralSurfaceSH.BOX_PROJECTION_OFFSET);
        }
        const normal = 'normal' in samples ? samples.normal : undefined;
        if (baked) {
            for (let i = 0; i < samples.points.length; ++i) {
                this.weights.push(limitProbeExtrapolation(data, samples.points[i], baked.weights[i], normal));
            }
        } else {
            const interpolation = new Vec4();
            const unfiltered = this.isPlanar && !data.hasRuntimeVisibility && !data.hasRuntimeMovableVisibility;
            let last = -1;
            for (const point of samples.points) {
                if (cooperative) yield;
                last = data.getInterpolationWeights(point, last, interpolation);
                // A failed visibility test must stay dark. Only bypass the query when none exists.
                if (unfiltered) {
                    this.weights.push(data.getRuntimeInterpolationSample(last, interpolation));
                    continue;
                }
                const weights = cooperative
                    ? yield* data.getVisibleRuntimeProbeWeightSteps(point, last, interpolation, true)
                    : data.getVisibleRuntimeProbeWeights(point, last, interpolation, true);
                this.weights.push(limitProbeExtrapolation(data, point, weights, normal));
            }
        }
        if ('edgeU' in samples) {
            if (baked?.resolution) this.contributingProbes = this.packProbeMasks(baked.ids, baked.masks, baked.resolution);
            else if (!baked && data.hasRuntimeMovableVisibility) this.contributingProbes = yield* this.prepareProbeMasks(samples, cooperative);
            this.coarseReceiver = data.registerCoarsePlaneReceiver(samples.points, samples.normal, this.weights);
            this.coarseWeights = this.coarseReceiver ? interpolateCoarsePlane(blockers) : null;
            this.localReceiver = data.registerLocalPlaneReceiver(samples.points, samples.normal);
            if (!data.hasRuntimePlanarReceivers && !data.runtimeGPUCoefficients && !blockers.length && this.contributingProbes.length > 1) {
                // Planes do not need a third projection row. Its zero default keeps old layouts unchanged.
                const loss = surfaceProbeBandwidthLoss(data, samples.edgeU, samples.edgeV, gridCellWidth, this.weights);
                this.values[UBONeuralSurfaceSH.BOX_PROJECTION_OFFSET] = loss;
                this.values[UBONeuralSurfaceSH.BOX_PROJECTION_OFFSET + 1] = 1 - (1 - loss) ** 3;
            }
        } else {
            this.localReceiver = data.registerLocalBoxReceiver(samples.points);
        }
    }

    public matches (data: LightProbesData, matrix: Mat4): boolean {
        return data === this.data && this.topology === data.tetrahedrons && this.visibilityRevision === data.runtimeVisibilityRevision
            && Mat4.strictEquals(this.matrix, matrix);
    }

    public get coefficientUploadSize (): number {
        const components = this.contributingProbes.length
            ? UBONeuralSurfaceSH.PROBE_SH_OFFSET + this.contributingProbes.length * UBOSHEnum.COUNT
            : 8 + this.weights.length * UBOSHEnum.COUNT;
        const diffuseEnd = this.isPlanar && (this.localReceiver || this.coarseReceiver) ? UBONeuralSurfaceSH.PROBE_INDICES_OFFSET : 0;
        return Math.max(components, diffuseEnd) * Float32Array.BYTES_PER_ELEMENT;
    }

    public get needsUpload (): boolean {
        return this.revision !== this.data.revision
            || this.localRevision !== (this.localReceiver?.revision ?? -1)
            || this.coarseRevision !== (this.coarseReceiver?.revision ?? -1);
    }

    /** Keeps masks, plane projections and blockers in the original shader layout. */
    public get gpuRanges (): RuntimeProbeGPUReceiverRange[] {
        const ranges: RuntimeProbeGPUReceiverRange[] = [{ offset: 8, samples: this.weights }];
        if (this.contributingProbes.length) ranges.push({ offset: UBONeuralSurfaceSH.PROBE_SH_OFFSET, samples: this.contributingProbes });
        return ranges;
    }

    public get hasLocalLighting (): boolean {
        return !!this.localReceiver || !!this.coarseReceiver;
    }

    /** A probe-only revision updates the volume buffer, never the static receiver layout. */
    public needsSharedLocalUpload (ringing: number): boolean {
        return this.localRevision !== (this.localReceiver?.revision ?? -1)
            || this.coarseRevision !== (this.coarseReceiver?.revision ?? -1)
            || (!this.isPlanar && !!this.localReceiver?.result && this.localRinging !== ringing);
    }

    private packSharedLocal (ringing: number): number {
        if (this.isPlanar) {
            this.updatePlanarDiffuse();
        } else {
            // SH projection and de-ringing are linear. Store only the local term and let
            // the shader blend it with the current shared field, including during fading.
            const local = this.localReceiver?.result;
            const count = SH.getBasisCount();
            this.values.fill(0, 8, 8 + this.weights.length * UBOSHEnum.COUNT);
            if (local && local.weight > 0) {
                for (let site = 0; site < this.weights.length; ++site) {
                    for (let i = 0; i < count; ++i) {
                        const src = (site * count + i) * 3;
                        const values = local.coefficients;
                        (surfaceCoefficients[i] ??= new Vec3()).set(values[src], values[src + 1], values[src + 2]);
                    }
                    const dst = 8 + site * UBOSHEnum.COUNT;
                    SH.reduceRinging(surfaceCoefficients, ringing);
                    SH.updateUBOData(this.values, dst, surfaceCoefficients);
                    this.values[dst + UBOSHEnum.COUNT - 1] = local.weight;
                }
            }
        }
        this.localRevision = this.localReceiver?.revision ?? -1;
        this.coarseRevision = this.coarseReceiver?.revision ?? -1;
        this.localRinging = ringing;
        // Prefix ends before the shared donor indices, cell metadata and visibility bits.
        return (this.isPlanar ? UBONeuralSurfaceSH.PROBE_INDICES_OFFSET : 8 + this.weights.length * UBOSHEnum.COUNT) * 4;
    }

    public uploadSharedLocal (device: Device, buffer: Buffer, ringing: number): void {
        const size = this.packSharedLocal(ringing);
        uploadRuntimeProbeSH(device, buffer, this.buffer, size);
    }

    /** Static world-space sampling and masks, independent of the current probe coefficients. */
    public uploadSharedLayout (device: Device, buffer: Buffer, ringing = 0): void {
        if (this.hasLocalLighting) this.packSharedLocal(ringing);
        const staging = sharedReceiverStaging ??= new Float32Array(this.values.length);
        staging.set(this.values);
        const slots = new Map(this.contributingProbes.map(({ indices }, slot) => [indices[0], slot]));
        for (const [site, sample] of this.weights.entries()) {
            const offset = site * 4;
            const ids = UBONeuralSurfaceSH.PROBE_INDICES_OFFSET + offset;
            const weights = UBONeuralSurfaceSH.PROBE_WEIGHTS_OFFSET + offset;
            const masks = UBONeuralSurfaceSH.SHARED_MASK_SLOTS_OFFSET + offset;
            for (let lane = 0; lane < 4; ++lane) {
                const probe = sample?.indices[lane] ?? 0;
                staging[ids + lane] = probe;
                staging[weights + lane] = sample?.weights[lane] ?? 0;
                if (this.isPlanar) staging[masks + lane] = slots.get(probe) ?? 0;
            }
        }
        if (this.isPlanar) this.packSharedPlaneCells(staging, slots);
        uploadRuntimeProbeSH(device, buffer, staging.buffer as ArrayBuffer);
    }

    private packSharedPlaneCells (staging: Float32Array, maskSlots: ReadonlyMap<number, number>): void {
        const base = UBONeuralSurfaceSH.PROBE_SH_OFFSET;
        const resolution = this.values[UBONeuralSurfaceSH.MASK_RESOLUTION_OFFSET];
        const wordsPerMask = resolution ** 2 / 32;
        const masks = new Uint32Array(this.buffer);
        const visibility = this.contributingProbes.map((_, slot) => {
            const start = UBONeuralSurfaceSH.PROBE_MASK_OFFSET + slot * wordsPerMask;
            const mask = masks.subarray(start, start + wordsPerMask);
            if (mask.every((word) => word === 0)) return 0;
            if (mask.every((word) => word === 0xffffffff)) return -1;
            return slot + 1;
        });
        for (let cell = 0; cell < gridCellWidth ** 2; ++cell) {
            const firstSite = cell % gridCellWidth + Math.floor(cell / gridCellWidth) * gridSize;
            // Cull only segments that cannot overlap this cell. Keep a conservative
            // margin around the shader's 1e-5 test and preserve the original order.
            const x = cell % gridCellWidth;
            const y = Math.floor(cell / gridCellWidth);
            const left = x / gridCellWidth - 2 * segmentEpsilon;
            const bottom = y / gridCellWidth - 2 * segmentEpsilon;
            const right = (x + 1) / gridCellWidth + 2 * segmentEpsilon;
            const top = (y + 1) / gridCellWidth + 2 * segmentEpsilon;
            const start = base + sharedBlockerIdsOffset + cell * UBONeuralSurfaceSH.MAX_BLOCKERS;
            let count = 0;
            for (let i = 0; i < staging[UBONeuralSurfaceSH.BLOCKER_COUNT_OFFSET]; ++i) {
                const b = UBONeuralSurfaceSH.BLOCKERS_OFFSET + i * 4;
                if (Math.min(staging[b], staging[b + 2]) > right || Math.max(staging[b], staging[b + 2]) < left
                    || Math.min(staging[b + 1], staging[b + 3]) > top || Math.max(staging[b + 1], staging[b + 3]) < bottom) continue;
                staging[start + count++] = i;
            }
            // Zero is reserved for an older layout without the table.
            staging[base + sharedBlockerCountsOffset + cell] = count + 1;
            const donors = new Map<number, number>();
            const weightStart = base + cell * maxCellDonors * 4;
            const idStart = base + sharedCellIdsOffset + cell * maxCellDonors;
            staging.fill(0, weightStart, weightStart + maxCellDonors * 4);
            for (let corner = 0; corner < 4; ++corner) {
                const site = firstSite + (corner % 2) + Math.floor(corner / 2) * gridSize;
                const sample = this.weights[site];
                if (!sample) continue;
                for (let lane = 0; lane < sample.indices.length; ++lane) {
                    const weight = sample.weights[lane];
                    if (!(weight > 0)) continue;
                    const probe = sample.indices[lane];
                    let donor = donors.get(probe);
                    if (donor === undefined) {
                        const slot = maskSlots.get(probe);
                        let mask = slot === undefined ? 0 : visibility[slot];
                        if (mask > 0) mask = sharedCellVisibility(masks, resolution, mask - 1, cell);
                        if (mask < 0) continue;
                        donor = donors.size;
                        donors.set(probe, donor);
                        staging[idStart + donor] = probe + mask * UBONeuralVolumeSH.MAX_PROBES;
                    }
                    staging[weightStart + donor * 4 + corner] += weight;
                }
            }
            staging[base + sharedCellCountsOffset + cell] = donors.size;
        }
    }

    public dispose (): void {
        this.localReceiver?.release();
        this.coarseReceiver?.release();
    }

    public update (reduceRinging: number): void {
        const coefficients = surfaceCoefficients;
        const local = this.isPlanar ? null : this.localReceiver?.result;
        const basisCount = SH.getBasisCount();
        const packed = getPackedProbeCoefficients(this.data, reduceRinging);
        this.values.fill(0, 8, UBONeuralSurfaceSH.BLOCKER_COUNT_OFFSET);
        for (const [index, weights] of this.weights.entries()) {
            const offset = 8 + index * UBOSHEnum.COUNT;
            if ((!local || local.weight <= 0) && weights?.indices.length === 1 && weights.weights[0] === 1) {
                writePackedProbe(this.data, weights, packed, this.values, offset);
                continue;
            }
            const hasProbe = this.data.getVisibleRuntimeSHCoefficients(weights, coefficients);
            if (local && local.weight > 0) {
                const fallback = 1 - local.weight;
                for (let basis = 0; basis < basisCount; ++basis) {
                    const offset = (index * basisCount + basis) * 3;
                    const probe = hasProbe ? coefficients[basis] : Vec3.ZERO;
                    (coefficients[basis] ??= new Vec3()).set(
                        probe.x * fallback + local.coefficients[offset] * local.weight,
                        probe.y * fallback + local.coefficients[offset + 1] * local.weight,
                        probe.z * fallback + local.coefficients[offset + 2] * local.weight,
                    );
                }
            } else if (!hasProbe) continue;
            SH.reduceRinging(coefficients, reduceRinging);
            SH.updateUBOData(this.values, offset, coefficients);
        }
        for (const [slot, probe] of this.contributingProbes.entries()) {
            writePackedProbe(this.data, probe, packed, this.values, UBONeuralSurfaceSH.PROBE_SH_OFFSET + slot * UBOSHEnum.COUNT);
        }
        if (this.isPlanar && (this.localReceiver || this.coarseReceiver)) {
            this.updatePlanarDiffuse();
        }
        this.revision = this.data.revision;
        this.localRevision = this.localReceiver?.revision ?? -1;
        this.coarseRevision = this.coarseReceiver?.revision ?? -1;
    }

    private updatePlanarDiffuse (): void {
        const detail = this.localReceiver?.result;
        const coarse = this.coarseReceiver?.result;
        const detailWeight = detail?.weight ?? 0;
        const coarseWeight = (1 - detailWeight) * (coarse?.weight ?? 0);
        const start = UBONeuralSurfaceSH.PLANAR_DIFFUSE_OFFSET;
        this.values.fill(0, start, UBONeuralSurfaceSH.PROBE_INDICES_OFFSET);
        for (let site = 0; site < this.weights.length; ++site) {
            const source = site * 3;
            const target = start + site * 4;
            // SH storage already incorporates the Lambertian 1/pi factor.
            if (detail && detailWeight > 0) {
                for (let channel = 0; channel < 3; ++channel) {
                    this.values[target + channel] = detail.coefficients[source + channel] * (detailWeight * inversePi);
                }
                this.values[target + 3] = detailWeight;
            }
            if (!coarse || !this.coarseWeights || !(coarseWeight > 0)) continue;
            let support = 0;
            for (let donor = 0; donor < coarseSampleUV.length; ++donor) {
                const weight = this.coarseWeights[site * coarseSampleUV.length + donor] * coarseWeight;
                support += weight;
                for (let channel = 0; channel < 3; ++channel) {
                    this.values[target + channel] += coarse.coefficients[donor * 3 + channel] * (weight * inversePi);
                }
            }
            this.values[target + 3] += support;
        }
    }

    private* prepareProbeMasks (samples: NeuralSurfaceSamples, cooperative: boolean): Generator<void, RuntimeProbeWeights[], undefined> {
        const probeSlots = new Map<number, number>();
        for (const sample of this.weights) {
            if (!sample) continue;
            for (const probe of sample.indices) {
                if (!probeSlots.has(probe)) probeSlots.set(probe, probeSlots.size);
            }
        }
        if (!probeSlots.size || probeSlots.size > UBONeuralSurfaceSH.MAX_PROBES) return [];

        const probeIds = Array.from(probeSlots.keys());
        const data = this.data;
        function* pack (resolution: 32 | 64): Generator<void, Uint32Array[] | null, undefined> {
            const masks: Uint32Array[] = [];
            for (const probe of probeIds) {
                if (cooperative) yield;
                const args = [samples.points[0], samples.edgeU, samples.edgeV, probe, resolution] as const;
                const mask = cooperative ? yield* data.getRuntimeSurfaceProbeMaskSteps(...args) : data.getRuntimeSurfaceProbeMask(...args);
                if (!mask || mask.length !== resolution * resolution / 32) return null;
                masks.push(mask);
            }
            return masks;
        }
        // A 64² mask uses four times the words, so broad surfaces can trade unused probe slots for detail.
        let resolution: 32 | 64 = 32;
        let masks: Uint32Array[] | null = null;
        if (probeIds.length * 4 <= UBONeuralSurfaceSH.MAX_PROBES
            && Math.max(samples.edgeU.lengthSqr(), samples.edgeV.lengthSqr()) > largeSurfaceExtent ** 2) {
            masks = yield* pack(64);
            if (masks) resolution = 64;
        }
        masks ??= yield* pack(32);
        if (!masks) return [];
        return this.packProbeMasks(probeIds, masks, resolution, probeSlots);
    }

    private packProbeMasks (
        probeIds: readonly number[],
        masks: readonly Uint32Array[],
        resolution: 32 | 64,
        probeSlots = new Map(probeIds.map((id, i) => [id, i])),
    ): RuntimeProbeWeights[] {
        const probes: RuntimeProbeWeights[] = [];
        const bits = new Uint32Array(this.buffer);
        const wordsPerProbe = resolution * resolution / 32;
        for (const [slot, probe] of probeIds.entries()) {
            bits.set(masks[slot], UBONeuralSurfaceSH.PROBE_MASK_OFFSET + slot * wordsPerProbe);
            probes.push({ indices: [probe], weights: [1] });
        }
        this.values[UBONeuralSurfaceSH.MASK_PROBE_COUNT_OFFSET] = probes.length;
        this.values[UBONeuralSurfaceSH.MASK_RESOLUTION_OFFSET] = resolution;
        for (const [site, sample] of this.weights.entries()) {
            if (!sample) continue;
            const offset = site * 4;
            for (const [i, probe] of sample.indices.entries()) {
                this.values[UBONeuralSurfaceSH.PROBE_INDICES_OFFSET + offset + i] = probeSlots.get(probe)!;
                this.values[UBONeuralSurfaceSH.PROBE_WEIGHTS_OFFSET + offset + i] = sample.weights[i];
            }
        }
        return probes;
    }
}

/** Prepares complete receiver data in batches after scene draws. */
export class NeuralSurfacePreparation {
    private static readonly pending = new Set<NeuralSurfacePreparation>();
    private static readonly frameBudgetMs = 3;
    // Installation on the next draw creates descriptors and uploads a full block
    // per receiver. Bound that cost even when every lookup hits the baked cache.
    private static readonly completedPerFrame = USE_PREVIEW_NEURAL_RECEIVER_BUDGET ? 24 : 8;
    private readonly matrix: Mat4;
    private readonly topology: LightProbesData['tetrahedrons'];
    private readonly visibilityRevision: number;
    private work: Generator<void, NeuralSurfaceProbeSamples | null, undefined> | null;
    private result: NeuralSurfaceProbeSamples | null = null;

    constructor (
        private readonly data: LightProbesData,
        matrix: Mat4,
        makeSamples: (world: Mat4) => NeuralSurfaceSamples | NeuralBoxSamples | null,
        readBakedVisibility = false,
    ) {
        this.matrix = matrix.clone();
        this.topology = data.tetrahedrons;
        this.visibilityRevision = data.runtimeVisibilityRevision;
        const world = this.matrix;
        this.work = (function* solve (): Generator<void, NeuralSurfaceProbeSamples | null, undefined> {
            const samples = makeSamples(world);
            if (!samples) return null;
            const baked = readBakedVisibility ? data.getBakedReceiverVisibility(samples) : undefined;
            return yield* NeuralSurfaceProbeSamples.prepareInSteps(data, world, samples, baked);
        }());
        const { pending } = NeuralSurfacePreparation;
        if (!pending.size) cclegacy.director.on(cclegacy.DirectorEvent.AFTER_DRAW, NeuralSurfacePreparation.advanceFrame);
        pending.add(this);
        ++data.receiverCacheStats.pending;
    }

    public matches (data: LightProbesData, matrix: Mat4): boolean {
        return this.current() && this.data === data && Mat4.strictEquals(this.matrix, matrix);
    }

    public get isPending (): boolean { return this.work !== null; }

    public take (): NeuralSurfaceProbeSamples | null {
        const receiver = this.result;
        this.result = null;
        return receiver;
    }

    public cancel (): void {
        this.work = null;
        this.result?.dispose();
        this.result = null;
        const { pending, advanceFrame } = NeuralSurfacePreparation;
        if (pending.delete(this)) --this.data.receiverCacheStats.pending;
        if (!pending.size) cclegacy.director.off(cclegacy.DirectorEvent.AFTER_DRAW, advanceFrame);
    }

    private current (): boolean {
        return this.topology === this.data.tetrahedrons && this.visibilityRevision === this.data.runtimeVisibilityRevision;
    }

    private advance (): boolean {
        if (!this.work) return true;
        if (!this.current()) {
            this.work = null;
            return true;
        }
        try {
            const step = this.work.next();
            if (!step.done) return false;
            this.result = step.value;
        } catch (error) {
            warn(`Neural probe surface preparation failed. ${String(error)}`);
        }
        this.work = null;
        return true;
    }

    private static advanceFrame (): void {
        const { pending, frameBudgetMs, completedPerFrame } = NeuralSurfacePreparation;
        const deadline = performance.now() + frameBudgetMs;
        let completed = 0;
        for (const work of pending) {
            while (!work.advance()) {
                if (performance.now() >= deadline) {
                    // A cache miss can span many frames. Give ready neighbors a turn.
                    pending.delete(work);
                    pending.add(work);
                    return;
                }
            }
            if (pending.delete(work)) --work.data.receiverCacheStats.pending;
            if (++completed === completedPerFrame || performance.now() >= deadline) break;
        }
        if (!pending.size) cclegacy.director.off(cclegacy.DirectorEvent.AFTER_DRAW, NeuralSurfacePreparation.advanceFrame);
    }
}

/** Limits per-receiver UBO refreshes after draw, retaining the previous values until a receiver's turn. */
export class NeuralSurfaceRefresh {
    private static readonly local = new Set<NeuralSurfaceRefresh>();
    private static readonly visible = new Set<NeuralSurfaceRefresh>();
    private static readonly background = new Set<NeuralSurfaceRefresh>();
    private static readonly frameBudgetMs = 3;
    private static readonly maxPerFrame = USE_PREVIEW_NEURAL_RECEIVER_BUDGET ? 256 : 4;
    private static readonly visibleQuota = 3;
    private static visibleCount = 0;
    private static localCount = 0;
    private queued = false;
    private flushing = false;

    constructor (private readonly refresh: () => void) {}

    public get isQueued (): boolean { return this.queued; }
    public get isFlushing (): boolean { return this.flushing; }

    public enqueue (visible: boolean, local = false): void {
        if (this.queued) return;
        const queues = NeuralSurfaceRefresh;
        if (!queues.local.size && !queues.visible.size && !queues.background.size) {
            cclegacy.director.on(cclegacy.DirectorEvent.AFTER_DRAW, queues.flushFrame);
        }
        (visible ? (local ? queues.local : queues.visible) : queues.background).add(this);
        this.queued = true;
    }

    /** A local lighting result may arrive while only the center fallback was queued. */
    public prioritizeLocal (): void {
        const queues = NeuralSurfaceRefresh;
        if (queues.visible.delete(this)) queues.local.add(this);
    }

    public cancel (): void {
        if (!this.queued) return;
        const queues = NeuralSurfaceRefresh;
        queues.local.delete(this);
        queues.visible.delete(this);
        queues.background.delete(this);
        this.queued = false;
        queues.stopIfIdle();
    }

    private static stopIfIdle (): void {
        if (this.local.size || this.visible.size || this.background.size) return;
        this.visibleCount = 0;
        this.localCount = 0;
        cclegacy.director.off(cclegacy.DirectorEvent.AFTER_DRAW, this.flushFrame);
    }

    private static flushFrame (): void {
        const queues = NeuralSurfaceRefresh;
        const deadline = performance.now() + queues.frameBudgetMs;
        for (let i = 0; i < queues.maxPerFrame; ++i) {
            // Visible receivers advance first, with one background turn for every three visible turns.
            const visible = (queues.visible.size || queues.local.size) && (!queues.background.size || queues.visibleCount < queues.visibleQuota);
            const local = visible && queues.local.size && (!queues.visible.size || queues.localCount < queues.visibleQuota);
            const pending = local ? queues.local : (visible ? queues.visible : queues.background);
            const next = pending.values().next();
            if (next.done) break;
            const job = next.value;
            queues.visibleCount = visible ? Math.min(queues.visibleCount + 1, queues.visibleQuota) : 0;
            if (visible) queues.localCount = local ? Math.min(queues.localCount + 1, queues.visibleQuota) : 0;
            pending.delete(job);
            job.queued = false;
            job.flushing = true;
            try {
                job.refresh();
            } finally {
                job.flushing = false;
            }
            if (performance.now() >= deadline) break;
        }
        queues.stopIfIdle();
    }
}
