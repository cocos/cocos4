import { createCPUProbeInference } from '../../cocos/gi/light-probe/neural/cpu-inference';
import { probeSpotAperture, probeSpotFluxGain } from '../../cocos/gi/light-probe/runtime/light-sources';
import { localResponse, localStride, localTransportFormat, predictLocalTransport } from '../../cocos/gi/light-probe/neural/local-transport';
import type { ProbeModel } from '../../cocos/gi/light-probe/runtime/types';

// An unoccluded, infinitesimal diffuse patch directly below a normal-incidence lamp.
const patch = new Float32Array(localStride);
patch.set([0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 0, -1, 0, 0, 0.001, 1]);
patch.fill(0xffffff, 16);

test.each([12, 50, 105])('resolved spot aperture agrees with finite direct lighting at %s degrees', (angle) => {
    const cosine = Math.cos(angle * Math.PI / 360);
    const fraction = (1 - cosine) / 2;
    for (const radius of [0.08, 0.95, 2]) {
        const range = 21;
        const aperture = probeSpotAperture(cosine, radius, range);
        const tint = probeSpotFluxGain(cosine, radius, range);
        let last = Infinity;
        for (const distance of [0.01, 0.3, 1, 3, 6, 14, 20.999, range]) {
            const input = [0, distance, 0, 0, -1, 0, cosine, 0.36];
            const value = tint * localResponse(patch, 0, input, 1 / (range * range), aperture);
            const expected = (1 - (distance / range) ** 4) ** 2 / (Math.PI * (radius ** 2 + fraction * distance ** 2));
            expect(value).toBeCloseTo(expected, 8);
            expect(value).toBeLessThan(last);
            last = value;
        }
    }
});

test('spot radii stay per light in both CPU batch paths, without changing unit response or omni inference', async () => {
    const model = { format: localTransportFormat, weights: patch, probeCount: 1 } as ProbeModel;
    const inference = createCPUProbeInference(model);
    const input = [0, 1, 0, 0, -1, 0, 0.9, 0.4];
    const omni = input.slice(0, 3);
    const aperture = probeSpotAperture(0.9, 0.95, 21);
    const profiles = [undefined, aperture, probeSpotAperture(0.9, 0.1, 21), aperture];
    const inputs = [input, input, input, omni];
    const ranges = [21, 21, 21, 21];
    const result = await inference.run(inputs, undefined, ranges, profiles);
    expect(inference.runSync!(inputs, ranges, profiles)).toEqual(result);
    expect(result[0]).toEqual(predictLocalTransport(model, input, 21));
    expect(result[1][0]).toBeGreaterThan(0);
    expect(result[1][0]).toBeLessThan(result[2][0]);
    expect(result[3]).toEqual(predictLocalTransport(model, omni, 21));
    expect(probeSpotAperture(0.9, 0, 21)).toBeUndefined();
    expect(probeSpotAperture(0.9, NaN, 21)).toBeUndefined();
});
