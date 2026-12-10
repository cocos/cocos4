import { geometry, Mat4, Vec3, Vec4 } from '../../core';
import { API } from '../../gfx';
import type { Buffer, Device } from '../../gfx';
import type { WebGPUBuffer } from '../../gfx/webgpu/webgpu-buffer';
import type { WebGPUDevice } from '../../gfx/webgpu/webgpu-device';
import type { LightProbesData } from '../../gi/light-probe/light-probe';
import type { LocalReceiverLighting } from '../../gi/light-probe/neural/local-receivers';
import type { RuntimeProbeWeights } from '../../gi/light-probe/neural/probe-visibility';
import { SH } from '../../gi/light-probe/sh';
import { UBONeuralSurfaceSH, UBOSHEnum } from '../../rendering/define';
import type { NeuralBoxSamples } from './neural-box-sh';

const axes = ['x', 'y', 'z'] as const;
const receiverBias = 0.035;
const gridSize = UBONeuralSurfaceSH.GRID_SIZE;
const largeSurfaceExtent = 5;
const inversePi = 1 / Math.PI;
const coarseSampleUV = [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.5]] as const;
const segmentEpsilon = 1e-5;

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

/** Use spatial sampling only for a plane whose vertices agree on the receiving side. */
export function getNeuralSurfacePlane (bounds: geometry.AABB, normals: ArrayLike<number>): NeuralSurfacePlane | null {
    const h = bounds.halfExtents;
    const thinAxis = axes.findIndex((axis) => h[axis] < 0.0001);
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

/** The geometry queries are rebuilt independently from the coefficient updates. */
export class NeuralSurfaceProbeSamples {
    public readonly buffer = new ArrayBuffer(UBONeuralSurfaceSH.SIZE);
    public readonly values = new Float32Array(this.buffer);
    public revision = -1;

    private readonly matrix: Mat4;
    private readonly topology: LightProbesData['tetrahedrons'];
    private readonly visibilityRevision: number;
    private readonly weights: (RuntimeProbeWeights | null)[];
    private readonly contributingProbes: RuntimeProbeWeights[];
    private readonly localReceiver: LocalReceiverLighting | null;
    private readonly coarseReceiver: LocalReceiverLighting | null;
    private readonly coarseWeights: Float32Array | null;
    private readonly isPlanar: boolean;
    private localRevision = -1;
    private coarseRevision = -1;

    constructor (public readonly data: LightProbesData, matrix: Mat4, samples: NeuralSurfaceSamples | NeuralBoxSamples) {
        this.matrix = matrix.clone();
        this.topology = data.tetrahedrons;
        this.visibilityRevision = data.runtimeVisibilityRevision;
        this.isPlanar = 'edgeU' in samples;
        this.values.set(samples.projection.subarray(0, 8));
        if ('edgeU' in samples) {
            const blockers = data.getRuntimeSurfaceBlockers(samples.points[0], samples.edgeU, samples.edgeV, UBONeuralSurfaceSH.MAX_BLOCKERS);
            this.values[UBONeuralSurfaceSH.BLOCKER_COUNT_OFFSET] = blockers.length / 4;
            this.values.set(blockers, UBONeuralSurfaceSH.BLOCKERS_OFFSET);
            this.coarseReceiver = data.registerCoarsePlaneReceiver(samples.points, samples.normal);
            this.coarseWeights = this.coarseReceiver ? interpolateCoarsePlane(blockers) : null;
        } else {
            this.values[UBONeuralSurfaceSH.BOX_MODE_OFFSET] = 1;
            this.values.set(samples.projection.subarray(8, 12), UBONeuralSurfaceSH.BOX_PROJECTION_OFFSET);
            this.coarseReceiver = null;
            this.coarseWeights = null;
        }
        const interpolation = new Vec4();
        let last = -1;
        this.weights = samples.points.map((point) => {
            last = data.getInterpolationWeights(point, last, interpolation);
            return data.getVisibleRuntimeProbeWeights(point, last, interpolation, true);
        });
        this.contributingProbes = 'edgeU' in samples ? this.prepareProbeMasks(samples) : [];
        this.localReceiver = 'edgeU' in samples
            ? data.registerLocalPlaneReceiver(samples.points, samples.normal)
            : data.registerLocalBoxReceiver(samples.points);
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

    public dispose (): void {
        this.localReceiver?.release();
        this.coarseReceiver?.release();
    }

    public update (reduceRinging: number): void {
        const coefficients: Vec3[] = [];
        const local = this.isPlanar ? null : this.localReceiver?.result;
        const basisCount = SH.getBasisCount();
        this.values.fill(0, 8, UBONeuralSurfaceSH.BLOCKER_COUNT_OFFSET);
        for (const [index, weights] of this.weights.entries()) {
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
            SH.updateUBOData(this.values, 8 + index * UBOSHEnum.COUNT, coefficients);
        }
        for (const [slot, probe] of this.contributingProbes.entries()) {
            if (!this.data.getVisibleRuntimeSHCoefficients(probe, coefficients)) continue;
            SH.reduceRinging(coefficients, reduceRinging);
            SH.updateUBOData(this.values, UBONeuralSurfaceSH.PROBE_SH_OFFSET + slot * UBOSHEnum.COUNT, coefficients);
        }
        if (this.isPlanar) {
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

    private prepareProbeMasks (samples: NeuralSurfaceSamples): RuntimeProbeWeights[] {
        const probeSlots = new Map<number, number>();
        for (const sample of this.weights) {
            if (!sample) continue;
            for (const probe of sample.indices) {
                if (!probeSlots.has(probe)) probeSlots.set(probe, probeSlots.size);
            }
        }
        if (!probeSlots.size || probeSlots.size > UBONeuralSurfaceSH.MAX_PROBES) return [];

        const probeIds = Array.from(probeSlots.keys());
        const pack = (resolution: 32 | 64): Uint32Array[] | null => {
            const masks: Uint32Array[] = [];
            for (const probe of probeIds) {
                const mask = this.data.getRuntimeSurfaceProbeMask(samples.points[0], samples.edgeU, samples.edgeV, probe, resolution);
                if (!mask || mask.length !== resolution * resolution / 32) return null;
                masks.push(mask);
            }
            return masks;
        };
        // A 64² mask uses four times the words, so broad surfaces can trade unused probe slots for detail.
        let resolution: 32 | 64 = 32;
        let masks: Uint32Array[] | null = null;
        if (probeIds.length * 4 <= UBONeuralSurfaceSH.MAX_PROBES
            && Math.max(samples.edgeU.lengthSqr(), samples.edgeV.lengthSqr()) > largeSurfaceExtent ** 2) {
            masks = pack(64);
            if (masks) resolution = 64;
        }
        masks ??= pack(32);
        if (!masks) return [];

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
