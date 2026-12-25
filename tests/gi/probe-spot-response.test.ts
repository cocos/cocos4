import { includesProbeLight } from '../../cocos/gi/light-probe/probe-volume-settings';
import type { Light } from '../../cocos/3d/lights/light-component';
import { probeSpotFluxGain } from '../../cocos/gi/light-probe/runtime/light-sources';
import { ProbeBounceBlend } from '../../cocos/gi/light-probe/runtime/probe-bounce-stage';

test('spot flux follows cone solid angle, finite aperture and range rather than a scene multiplier', () => {
    for (const degrees of [12, 45, 80, 120]) {
        const outer = Math.cos(degrees * Math.PI / 360);
        const fraction = (1 - outer) / 2;
        const gain = probeSpotFluxGain(outer, 0.35, 18);
        expect(gain).toBeGreaterThan(0);
        expect(gain).toBeLessThan(1 / fraction);
        expect(probeSpotFluxGain(outer, 0, 18)).toBeCloseTo(1 / fraction, 5);
        expect(probeSpotFluxGain(outer, 0.35, 4)).toBeLessThan(gain);
        expect(probeSpotFluxGain(outer, 1, 18)).toBeLessThan(gain);
        let integral = 0;
        for (let i = 0; i < 2048; ++i) {
            const d2 = (18 * (i + 0.5) / 2048) ** 2;
            integral += d2 / (0.35 ** 2 + fraction * d2);
        }
        expect(gain).toBeCloseTo(integral / 2048, 4);
    }
    expect(probeSpotFluxGain(1, 0.1, 0)).toBe(0);
    expect(Number.isFinite(probeSpotFluxGain(1, 0.1, 1e-8))).toBe(true);
});

test.each([true, false])('moving light limits a transient spike and never carries an occluded lobe (progressive %s)', (progressive) => {
    const filter = new ProbeBounceBlend();
    const pose = { input: [1, 0, 0], range: 10 };
    const next = { input: [1.06, 0, 0], range: 10 };
    const push = (before: Float32Array, target: Float32Array): void => {
        if (progressive) filter.accept(pose, next, before, target, true);
        else filter.acceptMotion(pose, next, before, target);
    };
    const a = new Float32Array(81).fill(1);
    const b = new Float32Array(81).fill(9).fill(0, 27, 54);
    b[3] = -3;
    push(a, b);
    expect(filter.values![0]).toBeGreaterThan(1);
    expect(filter.values![0]).toBeLessThan(9);
    expect(filter.values![3] / filter.values![0]).toBeCloseTo(-1 / 3);
    expect(filter.values![27]).toBe(0);
    const c = new Float32Array(81).fill(0).fill(20, 0, 27);
    push(b, c);
    expect(filter.values![54]).toBe(0);
    expect(filter.advance(c)).toBe(true);
    expect(filter.advance(c)).toBe(true);
    expect(filter.values).toBeUndefined();
    expect(b[3]).toBe(-3);
    filter.acceptMotion(next, { ...pose, input: [9, 0, 0] }, a, c);
    expect(filter.values).toBeUndefined();
});

test('spot lighting membership follows live bindings, including discovery, nulls and legacy single-light scenes', () => {
    const renderLight = {};
    const other = {};
    const owner = { ownsRenderLight: (source: object) => source === renderLight } as Light;
    expect(includesProbeLight([], other)).toBe(true);
    expect(includesProbeLight([], other, owner)).toBe(false);
    expect(includesProbeLight([null], renderLight, owner)).toBe(false);
    const lights: (Light | null)[] = [null, owner];
    expect(includesProbeLight(lights, renderLight)).toBe(true);
    expect(includesProbeLight(lights, other)).toBe(false);
    lights.pop();
    expect(includesProbeLight(lights, renderLight)).toBe(false);
});
