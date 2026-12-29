import type { Vec3 } from '../../../core';
import type { RuntimeProbeWeights } from '../../visibility/probe-visibility';
import type { ProbePlanarRayCount } from '../../cache/surface/types';

export { nominalProbeSpacing } from '../../visibility/probe-visibility';

export interface LocalReceiverLighting {
    readonly revision: number;
    readonly result: { readonly coefficients: Float32Array; readonly weight: number } | null;
    release(): void;
}

// The AOT builder follows type imports. A baked receiver only needs this contract,
// not the concrete local solver or its geometry Worker.
export interface LocalReceiverRegistry {
    register(
        points: readonly Readonly<Vec3>[],
        normal?: Readonly<Vec3>,
        weights?: readonly (RuntimeProbeWeights | null)[],
    ): LocalReceiverLighting | null;
}

const bandGains = [Math.PI, 2 * Math.PI / 3, 2 * Math.PI / 3, 2 * Math.PI / 3, Math.PI / 4,
    Math.PI / 4, Math.PI / 4, Math.PI / 4, Math.PI / 4];

export enum NeuralProbeSurfaceQuality {
    Low,
    Balanced,
    High,
}

export const planarQualitySettings = [
    { receiverBudget: 12, floorBudget: 4, raysPerSite: 32 },
    { receiverBudget: 30, floorBudget: 12, raysPerSite: 64 },
    { receiverBudget: 48, floorBudget: 16, raysPerSite: 96 },
] as const;

export function getProbePlanarRayCount (quality: NeuralProbeSurfaceQuality): ProbePlanarRayCount {
    return (planarQualitySettings[quality] ?? planarQualitySettings[NeuralProbeSurfaceQuality.Balanced]).raysPerSite;
}

export function accumulateProbeLighting (target: Float32Array, radiance: Float32Array, tint: readonly number[]): void {
    for (let i = 0; i < target.length; ++i) {
        target[i] += radiance[i] * bandGains[Math.floor(i / 3) % 9] * tint[i % 3];
    }
}
