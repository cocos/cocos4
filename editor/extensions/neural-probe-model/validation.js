'use strict';

const layouts = {
    omni: { format: 'cocos-neural-probe-radiance-sh-mlp-f32-v2', input: 3, hidden: 18 },
    spot: { format: 'cocos-neural-probe-spot-radiance-sh-mlp-f32-v1', input: 8, hidden: 48 },
    directional: { format: 'cocos-neural-probe-directional-radiance-sh-mlp-f32-v1', input: 3, hidden: 32 },
};

function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numbers(value, count) {
    return Array.isArray(value) && value.length === count
        && value.every((number) => Number.isFinite(Math.fround(typeof number === 'number' ? number : NaN)));
}

function storedFloats(value, count, compact) {
    if (!compact) return numbers(value, count);
    const byteLength = 4 * count;
    if (typeof value !== 'string' || value.length !== Math.ceil(byteLength / 3) * 4) return false;
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length !== byteLength || bytes.toString('base64') !== value) return false;
    for (let offset = 0; offset < byteLength; offset += 4) {
        if (!Number.isFinite(bytes.readFloatLE(offset))) return false;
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
    let positions;
    for (const model of value.models) {
        if (!record(model)) { return false; }
        const { lightKind = 'omni', layers, validation, placement, metrics } = model;
        const layout = Object.hasOwn(layouts, lightKind) && layouts[lightKind];
        if (!layout || kinds.has(lightKind) || model.format !== layout.format
            || (model.sourceKey !== undefined && (typeof model.sourceKey !== 'string' || !/^[a-f0-9]{64}$/.test(model.sourceKey)))
            || model.output !== 'incident-radiance-sh-rgb' || model.activation !== 'tanh'
            || model.probeStride !== 27 || model.probeCount !== probeCount
            || !numbers(layers, 4) || !layers.every((width) => Number.isSafeInteger(width) && width > 0)
            || layers[0] !== layout.input || layers[1] !== layout.hidden || layers[2] !== layout.hidden
            || layers[3] !== probeCount * 27
            || !numbers(model.inputCenter, layers[0]) || !numbers(model.inputScale, layers[0])
            || !model.inputScale.every((scale) => scale > 0)
            || !record(placement) || !Array.isArray(placement.positions) || placement.positions.length !== probeCount
            || !placement.positions.every((point) => numbers(point, 3)) || !record(model.lightDomain)
            || !numbers(model.lightDomain.min, 3) || !numbers(model.lightDomain.max, 3)
            || !model.lightDomain.min.every((point, axis) => point < model.lightDomain.max[axis])) { return false; }

        const weightCount = layers.slice(1).reduce((count, width, index) => count + width * (layers[index] + 1), 0);
        if (!storedFloats(model.weights, weightCount, compact) || !Array.isArray(validation) || validation.length < 1 || validation.length > 3
            || !validation.every((sample) => record(sample) && numbers(sample.position, layers[0])
                && storedFloats(sample.expected, layers[3], compact))
            || !Number.isFinite(placement.placementMs)
            || !fields(placement.stats, ['candidates', 'pilotCount', 'validation', 'learnedError', 'baselineError'])
            || !fields(model.training, ['samples', 'heldout', 'epochs', 'patchCount'])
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
