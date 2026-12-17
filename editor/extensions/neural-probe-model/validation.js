'use strict';

const layouts = {
    omni: { format: 'cocos-neural-probe-radiance-sh-mlp-f32-v2', input: 3, hidden: 18 },
    spot: { format: 'cocos-neural-probe-spot-radiance-sh-mlp-f32-v1', input: 8, hidden: 48 },
    directional: { format: 'cocos-neural-probe-directional-radiance-sh-mlp-f32-v1', input: 3, hidden: 32 },
};
const localTransportFormat = 'cocos-probe-local-transport-v1';

function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numbers(value, count) {
    return Array.isArray(value) && value.length === count
        && value.every((number) => Number.isFinite(Math.fround(typeof number === 'number' ? number : NaN)));
}

function validGain(value) {
    return value >= 0 && value <= 4;
}

function storedFloats(value, count, compact, gainStride = 0) {
    if (!compact) {
        if (!numbers(value, count)) return false;
        if (gainStride) {
            for (let i = 15; i < count; i += gainStride) if (!validGain(value[i])) return false;
        }
        return true;
    }
    const byteLength = 4 * count;
    if (typeof value !== 'string' || value.length !== Math.ceil(byteLength / 3) * 4) return false;
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length !== byteLength || bytes.toString('base64') !== value) return false;
    for (let offset = 0; offset < byteLength; offset += 4) {
        const number = bytes.readFloatLE(offset);
        if (!Number.isFinite(number)) return false;
        if ((gainStride === 1 || (gainStride && (offset / 4) % gainStride === 15)) && !validGain(number)) return false;
    }
    return true;
}

function fields(value, names) {
    return record(value) && names.every((name) => Number.isFinite(value[name]));
}

function samePoint(value, other) {
    return numbers(value, 3) && value.every((number, axis) => number === other[axis]);
}

function within(point, bounds) {
    return numbers(point, 3) && point.every((number, axis) => (
        number >= bounds.min[axis] && number <= bounds.max[axis]
    ));
}

function matchesVolume(value, target) {
    return value.models.every((model) => model.placement.positions.length === target.probeCount
        && (model.training?.bounces ?? 3) === (target.maximumBounces ?? 3)
        && model.placement.positions.every((point) => within(point, target.bounds))
        && samePoint(model.lightDomain.min, target.lightDomain.min)
        && samePoint(model.lightDomain.max, target.lightDomain.max));
}

function validateModelStructure(value) {
    if (!record(value)) return false;
    const compact = value.format === 'cocos-neural-probe-models-v2';
    if ((!compact && value.format !== 'cocos-neural-probe-models-v1') || !Array.isArray(value.models)
        || value.models.length < 1 || value.models.length > 3) { return false; }
    const probeCount = value.models[0]?.probeCount;
    if (!Number.isSafeInteger(probeCount) || probeCount <= 0) { return false; }

    const kinds = new Set();
    let localBase;
    let positions;
    for (const model of value.models) {
        if (!record(model)) { return false; }
        const { lightKind = 'omni', layers, validation, placement, metrics } = model;
        const layout = Object.hasOwn(layouts, lightKind) && layouts[lightKind];
        const local = model.format === localTransportFormat;
        if (!layout || kinds.has(lightKind)
            || (model.sourceKey !== undefined && (typeof model.sourceKey !== 'string' || !/^[a-f0-9]{64}$/.test(model.sourceKey)))
            || model.output !== 'incident-radiance-sh-rgb'
            || model.probeStride !== 27 || model.probeCount !== probeCount
            || !numbers(layers, 4) || !layers.every((width) => Number.isSafeInteger(width) && width > 0)
            || layers[0] !== layout.input
            || layers[3] !== probeCount * 27
            || !numbers(model.inputCenter, layers[0]) || !numbers(model.inputScale, layers[0])
            || !model.inputScale.every((scale) => scale > 0)
            || !record(placement) || !Array.isArray(placement.positions) || placement.positions.length !== probeCount
            || !placement.positions.every((point) => numbers(point, 3)) || !record(model.lightDomain)
            || !numbers(model.lightDomain.min, 3) || !numbers(model.lightDomain.max, 3)
            || !model.lightDomain.min.every((point, axis) => point < model.lightDomain.max[axis])) { return false; }

        if (local) {
            if (lightKind === 'directional' || probeCount > 128 || model.activation !== 'local-transport'
                || layers[1] > 128 * probeCount || layers[2] !== 32) return false;
        } else if (model.format !== layout.format || model.activation !== 'tanh'
            || layers[1] !== layout.hidden || layers[2] !== layout.hidden) return false;
        const shared = model.sharedTransportFrom !== undefined;
        if (shared) {
            if (!compact || !local || !localBase || model.sharedTransportFrom !== (localBase.lightKind ?? 'omni')
                || layers[1] !== localBase.layers[1]
                || !samePoint(model.lightDomain.min, localBase.lightDomain.min)
                || !samePoint(model.lightDomain.max, localBase.lightDomain.max)) return false;
        } else if (local) localBase = model;
        const weightCount = local ? layers[1] * (shared ? 1 : layers[2])
            : layers.slice(1).reduce((count, width, index) => count + width * (layers[index] + 1), 0);
        if (!storedFloats(model.weights, weightCount, compact, local ? (shared ? 1 : layers[2]) : 0)
            || !Array.isArray(validation) || validation.length < 1 || validation.length > 3
            || !validation.every((sample) => record(sample) && numbers(sample.position, layers[0])
                && storedFloats(sample.expected, layers[3], compact))
            || !Number.isFinite(placement.placementMs)
            || !fields(placement.stats, ['candidates', 'pilotCount', 'validation', 'learnedError', 'baselineError'])
            || !fields(model.training, ['samples', 'heldout', 'epochs', 'patchCount'])
            || (model.training.bounces !== undefined && ![1, 2, 3, 4].includes(model.training.bounces))
            || !fields(model.geometry, ['triangles', 'patches'])
            || !fields(model.timings, ['proxyMs', 'transportMs', 'teacherMs', 'fitMs', 'totalMs'])
            || !record(metrics)
            || ![metrics.heldoutRelativeL2, metrics.heldoutDiffuseRelativeL2].every((number) => number === null || Number.isFinite(number))) { return false; }

        if (positions && !positions.every((point, index) => samePoint(point, placement.positions[index]))) { return false; }
        positions = placement.positions;
        kinds.add(lightKind);
    }

    return true;
}

function validateModel(value, target) {
    return validateModelStructure(value) && matchesVolume(value, target);
}

module.exports = { matchesVolume, validateModel, validateModelStructure };
