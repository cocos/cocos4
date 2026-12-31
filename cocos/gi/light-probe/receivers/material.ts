import type { Material } from '../../../asset/assets/material';

function isStandardMaterial (material: Material | null | undefined): boolean {
    const name = material?.effectAsset?.name;
    return name === 'builtin-standard' || name === 'legacy/standard';
}

/** Opt in only when the first pass supplies Standard-compatible albedo, scale and PBR uniforms.
 * Capture still validates all three handles and skips transparent and alpha-tested passes. */
export function isNeuralProbeTrainingMaterial (material: Material | null | undefined): boolean {
    return isStandardMaterial(material) || material?.passes?.[0]?.defines?.USE_NEURAL_PROBE_TRAINING === true;
}

/** Custom lighting passes may explicitly declare that they consume the local probe SH block. */
export function isNeuralProbeReceiverMaterial (material: Material | null | undefined): boolean {
    return isStandardMaterial(material) || (material?.passes.some(
        (pass) => pass.defines.USE_NEURAL_PROBE_RECEIVER === true,
    ) ?? false);
}
