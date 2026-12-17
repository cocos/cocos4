import { localTransportFormat, predictLocalTransport } from './local-transport-worker.mjs';

export const modelFormat = 'cocos-neural-probe-radiance-sh-mlp-f32-v2';
export const spotModelFormat = 'cocos-neural-probe-spot-radiance-sh-mlp-f32-v1';
export const directionalModelFormat = 'cocos-neural-probe-directional-radiance-sh-mlp-f32-v1';
export const hiddenWidth = 18;
export const shBasisCount = 9;
export const probeStride = shBasisCount * 3;

export function layerSizes(probeCount, lightKind = 'omni') {
    if (lightKind === 'spot') return [8, 48, 48, probeCount * probeStride];
    if (lightKind === 'directional') return [3, 32, 32, probeCount * probeStride];
    return [3, hiddenWidth, hiddenWidth, probeCount * probeStride];
}

/** Match cocos/gi/light-probe/sh.ts. The direction is a world-space unit vector. */
export function evaluateSHBasis([x, y, z]) {
    return [
        0.282095,
        0.488603 * y,
        0.488603 * z,
        0.488603 * x,
        1.09255 * y * x,
        1.09255 * y * z,
        0.946175 * (z * z - 1 / 3),
        1.09255 * z * x,
        0.546274 * (x * x - y * y),
    ];
}

export const cosineBandGain = [
    Math.PI,
    2 * Math.PI / 3, 2 * Math.PI / 3, 2 * Math.PI / 3,
    Math.PI / 4, Math.PI / 4, Math.PI / 4, Math.PI / 4, Math.PI / 4,
];

/** Floats are probe-major, then basis function, then RGB. Cocos' UBO packer
 * divides by pi when evaluating diffuse irradiance, so this is unnormalized. */
export function radianceToIrradianceSH(radiance) {
    if (radiance.length % probeStride !== 0) throw new Error('Radiance SH layout is invalid.');
    return Float32Array.from(radiance, (coefficient, index) => (
        coefficient * cosineBandGain[Math.floor(index / 3) % shBasisCount]
    ));
}

/** Output-major weights followed by one bias per output, for each layer. */
export function weightCount(layers) {
    return layers.slice(1).reduce((count, output, index) => count + output * (layers[index] + 1), 0);
}

export function normalizeLight(position, center, scale) {
    return position.map((value, axis) => (value - center[axis]) / scale[axis]);
}

/** CPU reference of the exported model, also used to produce GPU parity fixtures. */
export function predictLight(artifact, position, range) {
    if (artifact.format === localTransportFormat) return predictLocalTransport(artifact, position, range);
    const { layers, weights, inputCenter, inputScale } = artifact;
    let inputs = normalizeLight(position, inputCenter, inputScale);
    let offset = 0;
    for (let layer = 1; layer < layers.length; ++layer) {
        const inputWidth = layers[layer - 1];
        const outputWidth = layers[layer];
        const biasOffset = offset + inputWidth * outputWidth;
        const outputs = new Float32Array(outputWidth);
        for (let row = 0; row < outputWidth; ++row) {
            let sum = weights[biasOffset + row];
            const weightBase = offset + row * inputWidth;
            for (let column = 0; column < inputWidth; ++column) {
                sum += weights[weightBase + column] * inputs[column];
            }
            outputs[row] = layer < layers.length - 1 ? Math.tanh(sum) : sum;
        }
        inputs = outputs;
        offset = biasOffset + outputWidth;
    }
    return inputs;
}
