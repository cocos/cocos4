export const planarBounceLimit = 2;

// Planar surface refinement is an auxiliary solver. Keep its old cost cap while
// allowing one-bounce scenes to exclude all higher-order contributions.
export function planarBounceCount(maximumBounces) {
    return Math.min(maximumBounces, planarBounceLimit);
}

export function checkedProbeBounceCount(count = defaultProbeBounceCount) {
    if (!Number.isInteger(count) || count < 1 || count > 4) throw new RangeError('Invalid diffuse probe bounce count.');
    return count;
}
export const defaultProbeRayCount = 96;
export const defaultProbeBounceCount = 3;
export const boxReceiverRayCount = 256;
export const coarsePlanarRayCount = 32;

// Keep the virtual emitter radius identical for training targets and live queries.
export const emitterRadius = 0.18;
export const lightSofteningSquared = emitterRadius ** 2;
