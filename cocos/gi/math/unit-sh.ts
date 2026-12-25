export const shBasisCount = 9;

/** Real SH through degree 2. Input must be a unit direction, in world space. */
export function evaluateUnitSH (index: number, x: number, y: number, z: number): number {
    switch (index) {
    case 0: return 0.282095;
    case 1: return 0.488603 * y;
    case 2: return 0.488603 * z;
    case 3: return 0.488603 * x;
    case 4: return 1.09255 * y * x;
    case 5: return 1.09255 * y * z;
    case 6: return 0.946175 * (z * z - 1 / 3);
    case 7: return 1.09255 * z * x;
    case 8: return 0.546274 * (x * x - y * y);
    default: throw new RangeError('Invalid spherical harmonic index.');
    }
}
