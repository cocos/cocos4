import { Vec3 } from '../../core';
import { LightProbesData } from './light-probe';

/** Builds the same receiver layout for every runtime indirect lighting source. */
export function createRuntimeProbeData (
    positions: ReadonlyArray<Readonly<Vec3>>,
    initialCoefficients?: Float32Array | null,
): LightProbesData {
    const data = new LightProbesData();
    data.updateProbes(positions.map(({ x, y, z }) => new Vec3(x, y, z)));
    data.updateTetrahedrons();
    if (data.empty()) throw new Error('Probe positions do not form a tetrahedral volume.');
    if (initialCoefficients !== undefined) data.setRuntimeCoefficients(initialCoefficients);
    return data;
}
