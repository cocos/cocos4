import { localProbeWeightFingerprint, readLocalProbeCorrections } from '../../cocos/gi/light-probe/neural/local-probe-correction';
import type { ProbeModel } from '../../cocos/gi/light-probe/neural/types';

function fixture (kind: 'omni' | 'spot' = 'omni') {
    const positions = [[0, 0, 0], [1, 0, 0]];
    const weights = new Float32Array([0.25, 0.5]);
    const model = {
        lightKind: kind,
        sourceKey: 'saved model',
        probeCount: 2,
        placement: { positions },
        weights,
    } as ProbeModel;
    const input = kind === 'spot' ? [0, 0, 0, 0, 0, 1, 0.8, 0.36] : [0, 0, 0];
    const entry = {
        lightKind: kind,
        sourceKey: model.sourceKey,
        weightFingerprint: localProbeWeightFingerprint(weights),
        probeCount: 2,
        probePositions: positions.map((point) => point.slice()),
        probeIndices: [1],
        range: 19,
        radius: 1,
        angularRadius: 0.8,
        coverage: 1,
        samples: [{ input, coefficients: Array<number>(27).fill(-2) }],
    };
    return { kind, model, input, entry, asset: { format: 'cocos-neural-probe-local-correction-v1', models: [entry] } };
}

test('local correction preserves raw inference and unaffected probes', () => {
    const { kind, model, input, asset } = fixture();
    const correction = readLocalProbeCorrections(asset, [model]).get(kind)!;
    const raw = new Float32Array(54).fill(3);
    const output = new Float32Array(raw.length);

    expect(correction.range).toBe(19);
    expect(correction.apply(input, raw, output)).toBe(true);
    expect(raw).toEqual(new Float32Array(54).fill(3));
    expect(output.slice(0, 27)).toEqual(new Float32Array(27).fill(3));
    expect(output.slice(27)).toEqual(new Float32Array(27).fill(-2));
    expect(correction.apply([0.5, 0, 0], raw, output)).toBe(true);
    expect(output[27]).toBe(2.0625);
    expect(correction.apply([1, 0, 0], raw, output)).toBe(false);
});

test('support respects spotlight direction and binds the exact trained model and layout', () => {
    const { kind, model, input, entry, asset } = fixture('spot');
    const correction = readLocalProbeCorrections(asset, [model]).get(kind)!;
    const raw = new Float32Array(54);
    const output = new Float32Array(raw.length);
    expect(correction.apply(input, raw, output)).toBe(true);
    expect(correction.apply([0, 0, 0, 0, 0, -1, 0.8, 0.36], raw, output)).toBe(false);

    expect(() => readLocalProbeCorrections(asset, [{ ...model, weights: new Float32Array([0.25, 0.75]) }])).toThrow('does not match');
    entry.probePositions[1][0] = 2;
    expect(() => readLocalProbeCorrections(asset, [model])).toThrow('does not match');
});

test('multiple regions apply only the greatest raw support and preserve the first on a tie', () => {
    const { kind, model, entry, asset } = fixture();
    const first = { ...entry, coverage: 2 };
    const second = {
        ...entry,
        probeIndices: [0],
        coverage: 0.1,
        samples: [{ input: [1, 0, 0], coefficients: Array<number>(27).fill(-7) }],
    };
    const correction = readLocalProbeCorrections({ ...asset, models: [{ lightKind: kind, regions: [first, second] }] }, [model]).get(kind)!;
    const raw = new Float32Array(54).fill(3);
    const output = new Float32Array(raw.length);

    expect(correction.range).toBe(19);
    expect(correction.apply([0.75, 0, 0], raw, output)).toBe(true);
    expect(output.slice(0, 27)).toEqual(new Float32Array(27).fill(-7));
    expect(output.slice(27)).toEqual(new Float32Array(27).fill(3));

    expect(correction.apply([0.5, 0, 0], raw, output)).toBe(true);
    expect(output.slice(0, 27)).toEqual(new Float32Array(27).fill(3));
    expect(output.slice(27)).toEqual(new Float32Array(27).fill(2.53125));
    expect(raw).toEqual(new Float32Array(54).fill(3));

    output.fill(1);
    expect(correction.apply([2, 0, 0], raw, output)).toBe(false);
    expect(output).toEqual(new Float32Array(54).fill(1));
});

test('region wrappers require a bounded count and a consistent model, light kind and range', () => {
    const { kind, model, entry, asset } = fixture();
    const load = (regions: unknown[]) => readLocalProbeCorrections({ ...asset, models: [{ lightKind: kind, regions }] }, [model]);

    expect(() => load([])).toThrow('Invalid local probe correction region count');
    expect(() => load(Array(7).fill(entry))).toThrow('Invalid local probe correction region count');
    expect(() => load([entry, { ...entry, lightKind: 'spot' }])).toThrow('Invalid light kind');
    expect(() => load([entry, { ...entry, range: 20 }])).toThrow('same light range');
    expect(() => load([entry, { ...entry, weightFingerprint: 'stale' }])).toThrow('does not match');
    expect(() => load([entry, { ...entry, probePositions: [[0, 0, 0], [2, 0, 0]] }])).toThrow('does not match');
});
