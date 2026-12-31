import type { ProbeLightKind } from './types';
import { layouts, localStride, localTransportFormat, probeStride } from './model-schema';

/** Validate dimensions before allocating weights. This pure check also runs in Creator. */
export function probeModelWeightCount (
    kind: ProbeLightKind,
    count: number,
    modelFormat: unknown,
    activation: unknown,
    layers: readonly number[],
): number {
    const { format, input, hidden } = layouts[kind];
    const output = count * probeStride;
    if (!Number.isSafeInteger(count) || count < 1 || !Array.isArray(layers) || layers.length !== 4
        || layers[0] !== input || layers[3] !== output) return 0;
    if (modelFormat === localTransportFormat) {
        const [, nodes, stride] = layers;
        if (kind === 'directional' || activation !== 'local-transport' || !Number.isSafeInteger(nodes)
            || count > 128 || nodes < 1 || nodes > count * 128 || stride !== localStride) return 0;
        return nodes * stride;
    }
    if (modelFormat !== format || activation !== 'tanh' || layers[1] !== hidden || layers[2] !== hidden) return 0;
    return hidden * (input + 1) + (hidden + output) * (hidden + 1);
}
