import { normalized } from '../../math/direction.mjs';
import { cosineBandGain, evaluateSHBasis, probeStride, shBasisCount } from '../../math/irradiance.mjs';

const envelope = [];
for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [-1, 0, 1]) {
    if (x || y || z) envelope.push(evaluateSHBasis(normalized([x, y, z])).map((basis, i) => basis * cosineBandGain[i]));
}

/** Keep a bounded residual around the geometric reference in reconstructed diffuse RGB.
 * The reference is approximate, so this is a conservative filter rather than
 * an assertion that the sampled environment captures every physical path.
 */
export function constrainProbePrediction(prediction, baseline, output = new Float32Array(baseline.length), confidence = 1) {
    if (!(baseline instanceof Float32Array) || !(output instanceof Float32Array) || output.length !== baseline.length
        || baseline.length % probeStride !== 0 || !baseline.every(Number.isFinite)) {
        throw new RangeError('Geometry guide requires matching finite radiance buffers.');
    }
    if (!(confidence > 0) || !(prediction instanceof Float32Array) || prediction.length !== baseline.length || !prediction.every(Number.isFinite)) {
        output.set(baseline);
        return output;
    }

    for (let probe = 0; probe < baseline.length; probe += probeStride) {
        for (let channel = 0; channel < 3; ++channel) {
            const base = probe + channel;
            let weight = baseline[base] > 0 ? 0.25 : 0;
            for (const direction of envelope) {
                if (!(weight > 0)) break;
                let physical = 0;
                let delta = 0;
                for (let basis = 0; basis < shBasisCount; ++basis) {
                    const i = base + 3 * basis;
                    physical += direction[basis] * baseline[i];
                    delta += direction[basis] * (prediction[i] - baseline[i]);
                }
                // Preserve both a dark path and the negative lobes caused by truncation of SH.
                // A coefficient can be negative even though the represented light is positive.
                const bound = Math.max(0, physical) * 0.25;
                if (delta > 1e-12) weight = Math.min(weight, (bound - Math.min(0, physical)) / delta);
                else if (delta < -1e-12) weight = Math.min(weight, bound / -delta);
            }
            weight *= Math.min(1, confidence);
            for (let basis = 0; basis < shBasisCount; ++basis) {
                const i = base + 3 * basis;
                output[i] = baseline[i] + weight * (prediction[i] - baseline[i]);
            }
        }
    }
    return output;
}
