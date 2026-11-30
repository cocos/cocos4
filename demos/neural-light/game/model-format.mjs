export const modelFormat = 'cocos-neural-probe-mlp-f32-v1';
export const hiddenWidth = 18;

export function layerSizes(probeCount) {
    return [3, hiddenWidth, hiddenWidth, probeCount * 3];
}

/** Output-major weights followed by one bias per output, for each layer. */
export function weightCount(layers) {
    return layers.slice(1).reduce((count, output, index) => count + output * (layers[index] + 1), 0);
}

export function normalizeLight(position, center, scale) {
    return position.map((value, axis) => (value - center[axis]) / scale[axis]);
}

/** CPU reference of the exported model, also used to produce GPU parity fixtures. */
export function predictLight(artifact, position) {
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
