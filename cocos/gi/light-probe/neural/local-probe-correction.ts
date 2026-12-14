import type { ProbeLightKind, ProbeModel } from './types';

const format = 'cocos-neural-probe-local-correction-v1';
const probeStride = 27; // Nine incident radiance SH bands, in RGB order.
const maximumRegions = 6;

interface LocalSample {
    input: number[];
    coefficients: Float32Array;
}

interface CorrectionRegion {
    readonly range: number;
    getSupport(input: readonly number[]): number;
    apply(radiance: Float32Array, output: Float32Array, total: number): void;
}

export interface LocalProbeCorrection {
    readonly range: number;
    apply(input: readonly number[], radiance: Float32Array, output: Float32Array): boolean;
}

function isRecord (value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function numbers (value: unknown, length: number): value is number[] {
    return Array.isArray(value) && value.length === length && value.every(Number.isFinite);
}

function positive (value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Match the training artifact that the physical samples were evaluated against. */
export function localProbeWeightFingerprint (weights: Float32Array): string {
    const words = new Uint32Array(weights.buffer, weights.byteOffset, weights.length);
    let hash = 2166136261;
    for (const word of words) hash = Math.imul(hash ^ word, 16777619) >>> 0;
    return hash.toString(16).padStart(8, '0');
}

function support (distance: number): number {
    return distance < 1 ? (1 - distance) ** 4 * (1 + 4 * distance) : 0;
}

function readRegion (kind: 'omni' | 'spot', entry: Record<string, unknown>, model: ProbeModel, fingerprint: string): CorrectionRegion | null {
    const { sourceKey, weightFingerprint, probeCount, probePositions, probeIndices, radius, angularRadius, coverage, range, samples } = entry;
    if (!model.sourceKey || sourceKey !== model.sourceKey || probeCount !== model.probeCount
        || weightFingerprint !== fingerprint
        || !Array.isArray(probePositions) || probePositions.length !== model.probeCount
        || !model.placement.positions.every((point, index) => numbers(probePositions[index], 3)
            && point.every((coordinate, axis) => coordinate === probePositions[index][axis]))) return null;
    if (!Array.isArray(probeIndices) || !probeIndices.length
        || !probeIndices.every((index) => Number.isInteger(index) && index >= 0 && index < model.probeCount)
        || new Set(probeIndices).size !== probeIndices.length || !positive(radius) || !positive(angularRadius)
        || !positive(coverage) || !positive(range) || !Array.isArray(samples) || !samples.length || samples.length > 512) {
        throw new Error('Invalid local probe correction support or indices.');
    }

    const indices = probeIndices as number[];
    const width = indices.length * probeStride;
    const anchors: LocalSample[] = samples.map((sample: unknown) => {
        if (!isRecord(sample) || !numbers(sample.input, kind === 'spot' ? 8 : 3) || !numbers(sample.coefficients, width)) {
            throw new Error('Invalid local probe correction sample.');
        }
        const { input } = sample;
        if (kind === 'spot' && (Math.abs(Math.hypot(input[3], input[4], input[5]) - 1) > 1e-3
            || input[6] < 0 || input[6] > 1 || input[7] < 0 || input[7] > 1)) {
            throw new Error('Invalid spotlight support in local probe correction.');
        }
        const coefficients = Float32Array.from(sample.coefficients);
        if (!coefficients.every(Number.isFinite)) throw new Error('Local probe correction coefficients are out of range.');
        return { input, coefficients };
    });
    const accumulated = new Float64Array(width);
    const weights = new Float64Array(anchors.length);

    return {
        range,
        getSupport (input): number {
            let total = 0;
            for (let i = 0; i < anchors.length; ++i) {
                const { input: pose } = anchors[i];
                let weight = support(Math.hypot(input[0] - pose[0], (input[1] - pose[1]) * 1.6, input[2] - pose[2]) / radius);
                if (weight && kind === 'spot') {
                    const cosine = input[3] * pose[3] + input[4] * pose[4] + input[5] * pose[5];
                    const angle = Math.acos(Math.max(-1, Math.min(1, cosine)));
                    weight *= support(Math.hypot(angle, (input[6] - pose[6]) * 3, (input[7] - pose[7]) * 2) / angularRadius);
                }
                weights[i] = weight;
                total += weight;
            }
            return total;
        },
        apply (radiance, output, total): void {
            accumulated.fill(0);
            for (let i = 0; i < anchors.length; ++i) {
                const weight = weights[i];
                if (!weight) continue;
                const { coefficients } = anchors[i];
                for (let j = 0; j < width; ++j) accumulated[j] += coefficients[j] * weight;
            }
            const alpha = Math.min(1, total / coverage);
            output.set(radiance);
            for (let row = 0; row < indices.length; ++row) {
                const start = indices[row] * probeStride;
                const target = row * probeStride;
                for (let i = 0; i < probeStride; ++i) {
                    output[start + i] = radiance[start + i] * (1 - alpha) + accumulated[target + i] * alpha / total;
                }
            }
        },
    };
}

function receiverCorrection (kind: 'omni' | 'spot', entry: Record<string, unknown>, model: ProbeModel): LocalProbeCorrection | null {
    const entries = 'regions' in entry ? entry.regions : [entry];
    if (!Array.isArray(entries) || !entries.length || entries.length > maximumRegions) {
        throw new Error('Invalid local probe correction region count.');
    }
    const fingerprint = localProbeWeightFingerprint(model.weights);
    const regions: CorrectionRegion[] = [];
    for (const region of entries as unknown[]) {
        if (!isRecord(region) || region.lightKind !== kind) throw new Error('Invalid light kind in local probe correction region.');
        const compiled = readRegion(kind, region, model, fingerprint);
        if (!compiled) return null;
        if (regions.length && compiled.range !== regions[0].range) {
            throw new Error('Local probe correction regions must share the same light range.');
        }
        regions.push(compiled);
    }

    return {
        range: regions[0].range,
        apply (input, radiance, output): boolean {
            let winner: CorrectionRegion | undefined;
            let greatestSupport = 0;
            for (let i = 0; i < regions.length; ++i) {
                const region = regions[i];
                const total = region.getSupport(input);
                // Stable asset order breaks ties so the bake and runtime make the same choice.
                if (total > greatestSupport) {
                    greatestSupport = total;
                    winner = region;
                }
            }
            if (!winner) return false;
            winner.apply(radiance, output, greatestSupport);
            return true;
        },
    };
}

/** Read an optional independent calibration, leaving the original model and its layout intact. */
export function readLocalProbeCorrections (
    value: unknown,
    models: readonly ProbeModel[],
): ReadonlyMap<ProbeLightKind, LocalProbeCorrection> {
    if (!isRecord(value) || value.format !== format || !Array.isArray(value.models) || value.models.length < 1 || value.models.length > 2) {
        throw new Error('Unrecognized local probe correction asset.');
    }
    const corrections = new Map<ProbeLightKind, LocalProbeCorrection>();
    const seen = new Set<ProbeLightKind>();
    for (const entry of value.models as unknown[]) {
        if (!isRecord(entry) || (entry.lightKind !== 'omni' && entry.lightKind !== 'spot') || seen.has(entry.lightKind)) {
            throw new Error('Invalid light kind in local probe correction asset.');
        }
        const kind = entry.lightKind;
        seen.add(kind);
        const model = models.find(({ lightKind = 'omni' }) => lightKind === kind);
        if (!model) continue;
        const correction = receiverCorrection(kind, entry, model);
        if (correction) corrections.set(kind, correction);
    }
    if (!corrections.size) throw new Error('Local probe correction does not match the active model weights or probe layout.');
    return corrections;
}
