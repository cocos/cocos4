import { localTransportFormat, validateLocalTransport } from './local-transport';
import { probeModelWeightCount } from './model-layout';
import { layouts, probeStride } from './model-schema';
import type { ProbeLightKind, ProbeModel, ProbePlacement } from './types';

/** Shared by decoded assets, cached models and freshly trained Worker results. */
export function isProbeModel (artifact: ProbeModel | undefined, placement: ProbePlacement, kind: ProbeLightKind): artifact is ProbeModel {
    if (!artifact) return false;
    const { count, min, max } = placement;
    const { input } = layouts[kind];
    const weightCount = probeModelWeightCount(kind, count, artifact.format, artifact.activation, artifact.layers);
    const positions = artifact.placement?.positions;
    return weightCount > 0
        && (artifact.lightKind ?? 'omni') === kind
        && artifact.probeCount === count
        && artifact.probeStride === probeStride && artifact.output === 'incident-radiance-sh-rgb'
        && artifact.inputCenter?.length === input && artifact.inputCenter.every(Number.isFinite)
        && artifact.inputScale?.length === input && artifact.inputScale.every((value) => Number.isFinite(value) && value > 0)
        && Array.isArray(positions) && positions.length === count
        && positions.every((point) => point.length === 3 && point.every((x, i) => Number.isFinite(x) && x >= min[i] && x <= max[i]))
        && artifact.weights instanceof Float32Array
        && artifact.weights.length === weightCount
        && (artifact.format === localTransportFormat
            ? validateLocalTransport(artifact.weights, count, artifact.layers)
            : artifact.weights.every(Number.isFinite));
}
