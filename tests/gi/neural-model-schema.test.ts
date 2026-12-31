import { TextEncoder } from 'node:util';
import { probeModelWeightCount } from '../../cocos/gi/light-probe/neural/model-layout';
import { layouts, localStride, localTransportFormat, probeStride } from '../../cocos/gi/light-probe/neural/model-schema';
import { sceneModelKeys } from '../../cocos/gi/light-probe/neural/scene-model-keys';
import type { ProbeLightKind, ProbeSceneSnapshot } from '../../cocos/gi/light-probe/runtime/types';

const kinds: ProbeLightKind[] = ['omni', 'spot', 'directional'];

test('Creator and playback accept the same dense and local probe dimensions before decoding', () => {
    const schema = require('../../editor/extensions/neural-probe-model/model-schema.json');
    const creator = require('../../editor/extensions/neural-probe-model/model-layout.js');
    expect(schema).toEqual({ layouts, localStride, localTransportFormat, probeStride });
    for (const kind of kinds) {
        const { format, input, hidden } = layouts[kind];
        const count = 56;
        const output = count * probeStride;
        const dense = [input, hidden, hidden, output];
        const local = [input, 2 * count, localStride, output];
        for (const check of [probeModelWeightCount, creator.probeModelWeightCount]) {
            expect(check(kind, count, format, 'tanh', dense)).toBe(
                dense.slice(1).reduce((sum, width, i) => sum + width * (dense[i] + 1), 0),
            );
            expect(check(kind, count, format, 'tanh', [input, hidden, hidden, output + 1])).toBe(0);
            expect(check(kind, count, localTransportFormat, 'local-transport', local))
                .toBe(kind === 'directional' ? 0 : local[1] * localStride);
            expect(check(kind, count, localTransportFormat, 'local-transport', [input, 1, localStride + 1, output])).toBe(0);
        }
    }
});

test('scene input v1 preserves existing model and cache keys in one hash pass', async () => {
    globalThis.TextEncoder ??= TextEncoder;
    const scene: ProbeSceneSnapshot = {
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        albedos: new Float32Array([0.6, 0.6, 0.6]),
        twoSided: new Uint8Array([0]),
        lightDomain: { min: [-1, -1, -1], max: [1, 1, 1] },
    };
    const placement = { ...scene.lightDomain, count: 8 };
    const subtle: SubtleCrypto = require('node:crypto').webcrypto.subtle;
    const digest = jest.spyOn(subtle, 'digest');
    let keys: Map<ProbeLightKind, string>;
    try {
        keys = await sceneModelKeys(scene, placement, kinds, subtle);
        // Hash each geometry input once and each light recipe once, including for legacy assets.
        expect(digest).toHaveBeenCalledTimes(3 + kinds.length);
    } finally {
        digest.mockRestore();
    }
    // Captured with the original cache.ts defaults before splitting the modules.
    expect(Array.from(keys)).toEqual([
        ['omni', '1dcc6447d19c1fe85f4c210e297d3b0aaef707653d120b04b8c663b55a4008f1'],
        ['spot', '19cdfe56c57659d28c9710e303094a6068358b3ffcf703672c35a578adbe7b7b'],
        ['directional', '49c9c9041cbae20364d13a634e929062236f85f08e6432bfb480bced6d58e328'],
    ]);
});
