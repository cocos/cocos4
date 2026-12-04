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

function validateModel(value, target) {
    if (!record(value) || value.format !== 'cocos-neural-probe-models-v1' || !Array.isArray(value.models)
        || value.models.length < 1 || value.models.length > 3) return false;

    const kinds = new Set();
    let positions;
    for (const model of value.models) {
        if (!record(model)) return false;
        const { lightKind = 'omni', layers, validation, placement, metrics } = model;
        const layout = Object.hasOwn(layouts, lightKind) && layouts[lightKind];
        if (!layout || kinds.has(lightKind) || model.format !== layout.format
            || model.output !== 'incident-radiance-sh-rgb' || model.activation !== 'tanh'
            || model.probeStride !== 27 || model.probeCount !== target.probeCount
            || !numbers(layers, 4) || !layers.every((width) => Number.isSafeInteger(width) && width > 0)
            || layers[0] !== layout.input || layers[1] !== layout.hidden || layers[2] !== layout.hidden
            || layers[3] !== target.probeCount * 27
            || !numbers(model.inputCenter, layers[0]) || !numbers(model.inputScale, layers[0])
            || !model.inputScale.every((scale) => scale > 0)
            || !record(placement) || !Array.isArray(placement.positions) || !record(model.lightDomain)) return false;

        const weightCount = layers.slice(1).reduce((count, width, index) => count + width * (layers[index] + 1), 0);
        if (!numbers(model.weights, weightCount) || !Array.isArray(validation) || validation.length < 1 || validation.length > 3
            || !validation.every((sample) => record(sample) && numbers(sample.position, layers[0]) && numbers(sample.expected, layers[3]))
            || !Number.isFinite(placement.placementMs)
            || !fields(placement.stats, ['candidates', 'pilotCount', 'validation', 'learnedError', 'baselineError'])
            || !fields(model.training, ['samples', 'heldout', 'epochs', 'patchCount'])
            || !fields(model.geometry, ['triangles', 'patches'])
            || !fields(model.timings, ['proxyMs', 'transportMs', 'teacherMs', 'fitMs', 'totalMs'])
            || !record(metrics)
            || ![metrics.heldoutRelativeL2, metrics.heldoutDiffuseRelativeL2].every((number) => number === null || Number.isFinite(number))) return false;

        if (positions && !positions.every((point, index) => samePoint(point, placement.positions[index]))) return false;
        positions = placement.positions;
        kinds.add(lightKind);
    }

    return matchesVolume(value, target);
}

module.exports = { matchesVolume, validateModel };
