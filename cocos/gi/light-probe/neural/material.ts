import type { Material } from '../../../asset/assets/material';

/** Both built-in standard effects consume the neural probe SH block. */
export function isNeuralProbeMaterial (material: Material | null | undefined): boolean {
    const name = material?.effectAsset?.name;
    return name === 'builtin-standard' || name === 'legacy/standard';
}
