import type { ProbeLightKind } from './types';

export const trainingOptions = {
    // The wider position coverage helps capture changes in diffuse bounce between nearby lamp poses.
    omni: { trainingCount: 640, heldoutCount: 24, epochs: 420, seed: 4211 },
    spot: { trainingCount: 512, heldoutCount: 24, epochs: 280, seed: 4211 },
    directional: { trainingCount: 192, heldoutCount: 24, epochs: 220, seed: 4211 },
};

export enum NeuralProbeTrainingQuality {
    Auto,
    Fast,
    Detailed,
}

export interface ProbeTrainingOptions {
    trainingCount: number;
    heldoutCount: number;
    epochs: number;
    seed: number;
    adaptiveSampling?: boolean;
    maximumBounces?: number;
}

export type ProbeTrainingRecipes = Record<ProbeLightKind, ProbeTrainingOptions>;

export const maxNeuralProbeTrainingPoses = 2048;

export function getProbeTrainingRecipes (quality = NeuralProbeTrainingQuality.Auto, maxPoses = 0, maximumBounces = 3): ProbeTrainingRecipes {
    const posesOverride = Number.isFinite(maxPoses) && maxPoses > 0
        ? Math.min(maxNeuralProbeTrainingPoses, Math.max(32, Math.round(maxPoses))) : 0;
    const fast = quality === NeuralProbeTrainingQuality.Fast;
    const detailed = quality === NeuralProbeTrainingQuality.Detailed;
    const poseScale = fast ? 0.5 : detailed ? 1.6 : 1;
    const getRecipe = (kind: ProbeLightKind): ProbeTrainingOptions => {
        const base = trainingOptions[kind];
        return {
            ...base,
            trainingCount: posesOverride || Math.round(base.trainingCount * poseScale),
            epochs: fast ? Math.round(base.epochs * 0.7) : base.epochs,
            adaptiveSampling: kind === 'omni' && !fast,
            // Omit the historical default to preserve serialized source keys.
            ...(maximumBounces !== 3 && { maximumBounces }),
        };
    };
    return { omni: getRecipe('omni'), spot: getRecipe('spot'), directional: getRecipe('directional') };
}
