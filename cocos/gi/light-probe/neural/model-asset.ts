/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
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

import { probeModelWeightCount } from './model-layout';
import { probeStride as expectedProbeStride } from './model-schema';
import { isProbeModel } from './model-validation';
import { localStride, localTransportFormat } from './local-transport';
import { decodeProbeFloats, encodeProbeFloats } from './model-float-storage';
import type { ProbeBounds, ProbeLightKind, ProbeModel, ProbePlacement, ProbePoint } from './types';

const legacyAssetFormat = 'cocos-neural-probe-models-v1';
const assetFormat = 'cocos-neural-probe-models-v2';
const gainOffset = 15;

type SerializedProbeModel = Omit<ProbeModel, 'weights' | 'validation'> & {
    /** With a preceding local model as the base, weights contains only per-node gains. */
    sharedTransportFrom?: 'omni' | 'spot';
    weights: string;
    validation: { position: number[]; expected: string }[];
};

export interface NeuralProbeModelAssetData {
    format: typeof assetFormat;
    models: SerializedProbeModel[];
}

function encodeWeights (model: ProbeModel, base?: ProbeModel): Pick<SerializedProbeModel, 'weights' | 'sharedTransportFrom'> {
    const { weights, layers } = model;
    const kind = base?.lightKind ?? 'omni';
    if (base && base !== model && model.format === localTransportFormat && kind !== 'directional'
        && (model.lightKind ?? 'omni') === (kind === 'omni' ? 'spot' : 'omni')
        && model.probeCount === base.probeCount && layers[1] === base.layers[1]
        && layers[2] === localStride && base.layers[2] === localStride && layers[3] === base.layers[3]
        && weights.length === base.weights.length && weights.length === layers[1] * localStride
        && sameNumbers(model.lightDomain.min, base.lightDomain.min) && sameNumbers(model.lightDomain.max, base.lightDomain.max)
        && model.placement.positions.length === base.placement.positions.length
        && model.placement.positions.every((point, i) => sameNumbers(point, base.placement.positions[i]))) {
        const gains = new Float32Array(layers[1]);
        for (let i = 0; i < weights.length; ++i) {
            if (i % localStride === gainOffset) gains[Math.floor(i / localStride)] = weights[i];
            // Preserve even signed zero in the common transport.
            else if (!Object.is(weights[i], base.weights[i])) return { weights: encodeProbeFloats(weights) };
        }
        return { sharedTransportFrom: kind, weights: encodeProbeFloats(gains) };
    }
    return { weights: encodeProbeFloats(weights) };
}

export function serializeProbeModels (models: readonly ProbeModel[]): NeuralProbeModelAssetData {
    const base = models.find((model) => model.format === localTransportFormat);
    return {
        format: assetFormat,
        models: models.map((model) => ({
            ...model,
            layers: [...model.layers],
            inputCenter: [...model.inputCenter],
            inputScale: [...model.inputScale],
            lightDomain: { min: [...model.lightDomain.min], max: [...model.lightDomain.max] },
            placement: {
                ...model.placement,
                positions: model.placement.positions.map((position) => [...position]),
                stats: { ...model.placement.stats },
            },
            training: { ...model.training },
            geometry: { ...model.geometry },
            metrics: { ...model.metrics },
            timings: { ...model.timings },
            ...encodeWeights(model, base),
            validation: model.validation.map(({ position, expected }) => ({ position: [...position], expected: encodeProbeFloats(expected) })),
        })),
    };
}

function isRecord (value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isModelAsset (value: unknown): value is { format: typeof assetFormat | typeof legacyAssetFormat; models: unknown[] } {
    return isRecord(value) && (value.format === assetFormat || value.format === legacyAssetFormat) && Array.isArray(value.models);
}

/** Read the training identity even when the target volume's bounds have changed. */
export function readTrainingSourceKeys (value: unknown): Map<ProbeLightKind, string> | null {
    if (!isModelAsset(value)
        || value.models.length < 1 || value.models.length > 3) return null;
    const keys = new Map<ProbeLightKind, string>();
    for (const model of value.models) {
        if (!isRecord(model)) return null;
        const { lightKind = 'omni', sourceKey } = model;
        if ((lightKind !== 'omni' && lightKind !== 'spot' && lightKind !== 'directional')
            || typeof sourceKey !== 'string' || !/^[a-f0-9]{64}$/.test(sourceKey) || keys.has(lightKind)) return null;
        keys.set(lightKind, sourceKey);
    }
    return keys;
}

function hasNumbers (value: unknown, length: number): value is number[] {
    if (!Array.isArray(value) || value.length !== length) return false;
    for (const number of value) if (!Number.isFinite(number)) return false;
    return true;
}

function sameNumbers (a: readonly number[], b: readonly number[]): boolean {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

function hasNumbersIn (value: unknown, fields: readonly string[]): boolean {
    return isRecord(value) && fields.every((field) => Number.isFinite(value[field]));
}

function decodeModel (
    value: unknown,
    placement: ProbePlacement,
    lightDomain: ProbeBounds,
    compact: boolean,
    decodedModels: ReadonlyMap<ProbeLightKind, ProbeModel>,
): ProbeModel {
    if (!isRecord(value)) throw new Error('Invalid neural probe model entry.');
    const { sharedTransportFrom, ...entry } = value;
    const {
        lightKind = 'omni', layers, weights, validation, inputCenter, inputScale, activation, output, probeStride,
        lightDomain: trainedDomain, placement: trainedPlacement, training, geometry, metrics, timings, sourceKey,
    } = value;
    if (lightKind !== 'omni' && lightKind !== 'spot' && lightKind !== 'directional') {
        throw new Error('Unsupported neural probe light kind.');
    }
    if (decodedModels.has(lightKind)) throw new Error('Duplicate light kind in neural probe model asset.');
    if (sourceKey !== undefined && (typeof sourceKey !== 'string' || !/^[a-f0-9]{64}$/.test(sourceKey))) {
        throw new Error('The saved neural probe training fingerprint is invalid.');
    }
    if (!isRecord(trainedDomain) || !hasNumbers(trainedDomain.min, 3) || !hasNumbers(trainedDomain.max, 3)
        || !sameNumbers(trainedDomain.min, lightDomain.min) || !sameNumbers(trainedDomain.max, lightDomain.max)) {
        throw new Error('The saved neural probe light bounds do not match this volume.');
    }
    if (output !== 'incident-radiance-sh-rgb' || probeStride !== expectedProbeStride
        || !hasNumbers(layers, 4)
        || !hasNumbers(inputCenter, layers[0]) || !hasNumbers(inputScale, layers[0])
        || !isRecord(trainedPlacement) || !Array.isArray(trainedPlacement.positions)
        || trainedPlacement.positions.length !== placement.count) {
        throw new Error('The saved neural probe model has invalid dimensions.');
    }
    for (const point of trainedPlacement.positions) {
        if (!hasNumbers(point, 3)) throw new Error('The saved neural probe positions are invalid.');
    }
    const weightCount = probeModelWeightCount(lightKind, placement.count, value.format, activation, layers);
    if (!weightCount) throw new Error('The saved neural probe model has invalid dimensions.');
    let modelWeights: Float32Array | null;
    if (sharedTransportFrom === undefined) {
        modelWeights = readFloats(weights, weightCount, compact);
    } else {
        // Only a preceding, independently validated opposite light kind can
        // supply the base. This rules out self-references and cycles.
        const source = lightKind === 'omni' ? 'spot' : 'omni';
        const base = decodedModels.get(source);
        if (!compact || value.format !== localTransportFormat || sharedTransportFrom !== source
            || base?.format !== localTransportFormat || base.weights.length !== weightCount) {
            throw new Error('Invalid shared probe transport source.');
        }
        const gains = decodeProbeFloats(weights, layers[1]);
        if (!gains) throw new Error('Invalid shared probe transport gains.');
        modelWeights = base.weights.slice();
        for (let i = 0; i < gains.length; ++i) modelWeights[i * localStride + gainOffset] = gains[i];
    }
    if (!modelWeights || !Array.isArray(validation) || validation.length < 1 || validation.length > 3) {
        throw new Error('The saved neural probe weights or inference fixtures are invalid.');
    }
    const fixtures = [] as ProbeModel['validation'];
    for (const sample of validation) {
        if (!isRecord(sample) || !hasNumbers(sample.position, layers[0])) {
            throw new Error('The saved neural probe inference fixtures are invalid.');
        }
        const expected = readFloats(sample.expected, layers[3], compact);
        if (!expected) throw new Error('The saved neural probe inference fixtures are out of range.');
        fixtures.push({ position: sample.position, expected });
    }
    if (!Number.isFinite(trainedPlacement.placementMs)
        || !hasNumbersIn(trainedPlacement.stats, ['candidates', 'pilotCount', 'validation', 'learnedError', 'baselineError'])
        || !hasNumbersIn(training, ['samples', 'heldout', 'epochs', 'patchCount']) || !hasNumbersIn(geometry, ['triangles', 'patches'])
        || !hasNumbersIn(timings, ['proxyMs', 'transportMs', 'teacherMs', 'fitMs', 'totalMs']) || !isRecord(metrics)
        || (metrics.heldoutRelativeL2 !== null && !Number.isFinite(metrics.heldoutRelativeL2))
        || (metrics.heldoutDiffuseRelativeL2 !== null && !Number.isFinite(metrics.heldoutDiffuseRelativeL2))) {
        throw new Error('The saved neural probe model metadata is invalid.');
    }

    const decoded = { ...entry, weights: modelWeights, validation: fixtures } as unknown as ProbeModel;
    if (!isProbeModel(decoded, placement, lightKind)) throw new Error('The saved neural probe model does not match this volume.');
    return decoded;
}

function readFloats (value: unknown, count: number, compact: boolean): Float32Array | null {
    if (compact) return decodeProbeFloats(value, count);
    if (!hasNumbers(value, count)) return null;
    const floats = Float32Array.from(value);
    return floats.every(Number.isFinite) ? floats : null;
}

export function deserializeProbeModels (
    value: unknown,
    placement: ProbePlacement,
    lightDomain: ProbeBounds,
    maximumBounces?: number,
): Map<ProbeLightKind, ProbeModel> {
    if (!isModelAsset(value)
        || value.models.length < 1 || value.models.length > 3) {
        throw new Error('Unrecognized neural probe model asset.');
    }
    const models = new Map<ProbeLightKind, ProbeModel>();
    let positions: ProbeModel['placement']['positions'] | undefined;
    for (const entry of value.models) {
        const model = decodeModel(entry, placement, lightDomain, value.format === assetFormat, models);
        // Older assets have no bounce metadata and used the original three-bounce teacher.
        if (maximumBounces !== undefined && (model.training.bounces ?? 3) !== maximumBounces) {
            throw new Error('The saved model uses a different bounce count. Retrain and save the model.');
        }
        const kind = model.lightKind ?? 'omni';
        const current = model.placement.positions;
        if (positions && !positions.every((point, index) => sameNumbers(point, current[index]))) {
            throw new Error('The saved neural probe models must share the same probe positions.');
        }
        positions = current;
        models.set(kind, model);
    }
    return models;
}

/** Validates the layout carried by a saved model, independently of the count selected for new training. */
export function readSavedProbeLayout (value: unknown, bounds: ProbeBounds, lightDomain: ProbeBounds): readonly ProbePoint[] {
    const first = isModelAsset(value) ? value.models[0] : null;
    const count = isRecord(first) ? first.probeCount : null;
    const { min, max } = bounds;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 8 || count > 128
        || !hasNumbers(min, 3) || !hasNumbers(max, 3) || !min.every((coordinate, axis) => coordinate < max[axis])) {
        throw new Error('Invalid saved probe layout or bounds.');
    }
    // Deserialization rejects empty assets. Avoid array destructuring a Map iterator in loose builds.
    const model = deserializeProbeModels(value, { min, max, count }, lightDomain).values().next().value as ProbeModel;
    return model.placement.positions;
}
