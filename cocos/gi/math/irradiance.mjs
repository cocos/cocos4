import { evaluateUnitSH, shBasisCount } from './unit-sh-worker.mjs';

export { shBasisCount };
export const probeStride = shBasisCount * 3;

export function evaluateSHBasis([x, y, z]) {
    const result = new Array(shBasisCount);
    for (let i = 0; i < shBasisCount; ++i) result[i] = evaluateUnitSH(i, x, y, z);
    return result;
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
