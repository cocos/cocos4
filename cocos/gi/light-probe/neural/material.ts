import type { Material } from '../../../asset/assets/material';

/** The scene sampler understands the diffuse material inputs of these effects. */
export function isNeuralProbeTrainingMaterial (material: Material | null | undefined): boolean {
    const name = material?.effectAsset?.name;
    return name === 'builtin-standard' || name === 'legacy/standard';
}

/** Custom lighting passes may explicitly declare that they consume the local probe SH block. */
export function isNeuralProbeReceiverMaterial (material: Material | null | undefined): boolean {
    return isNeuralProbeTrainingMaterial(material) || (material?.passes.some(
        (pass) => pass.defines.USE_NEURAL_PROBE_RECEIVER === true,
    ) ?? false);
}
