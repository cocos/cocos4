import { geometry, Mat4, Vec3 } from '../../cocos/core';
import { Director, director } from '../../cocos/game/director';
import { API } from '../../cocos/gfx';
import type { Buffer, Device } from '../../cocos/gfx';
import { LightProbesData } from '../../cocos/gi/light-probe/light-probe';
import { makeNeuralBoxSamples } from '../../cocos/render-scene/scene/neural-box-sh';
import { NeuralSurfacePreparation, NeuralSurfaceProbeSamples, NeuralSurfaceRefresh } from '../../cocos/render-scene/scene/neural-surface-sh';
import { UBONeuralSurfaceSH, UBOSHEnum } from '../../cocos/rendering/define';

test('a fully baked room still spreads receiver installations over frames and cancels without leaking pending work', () => {
    const data = new LightProbesData();
    const matrix = new Mat4();
    const box = makeNeuralBoxSamples(new geometry.AABB(1, 1, 1, 0.5, 0.5, 0.5), matrix)!;
    const lookup = jest.spyOn(data, 'getBakedReceiverVisibility').mockReturnValue({
        weights: box.points.map(() => ({ indices: [1], weights: [1] })),
        resolution: 0, ids: [], masks: [], blockers: [],
    });
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    const jobs = Array.from({ length: 367 }, () => new NeuralSurfacePreparation(data, matrix, () => box, true));
    try {
        jobs[0].cancel();
        jobs[0].cancel();
        expect(data.receiverCacheStats.pending).toBe(366);
        for (let frame = 1; frame <= 46; ++frame) {
            director.emit(Director.EVENT_AFTER_DRAW);
            expect(lookup).toHaveBeenCalledTimes(Math.min(frame * 8, 366));
            expect(data.receiverCacheStats.pending).toBe(Math.max(0, 366 - frame * 8));
        }
    } finally {
        jobs.forEach((job) => job.cancel());
        clock.mockRestore();
    }
    expect(data.receiverCacheStats.pending).toBe(0);
});

test('newly arrived visible local terms outrank queued center fallbacks without starving background receivers', () => {
    const order: number[] = [];
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    const jobs = Array.from({ length: 8 }, (_, index) => new NeuralSurfaceRefresh(() => order.push(index)));
    try {
        jobs.forEach((job, i) => job.enqueue(i !== 0, i > 3));
        jobs[1].prioritizeLocal();
        jobs[6].cancel();
        director.emit(Director.EVENT_AFTER_DRAW);
        expect(order).toEqual([4, 5, 7, 0]);
        director.emit(Director.EVENT_AFTER_DRAW);
        expect(order).toEqual([4, 5, 7, 0, 2, 1, 3]);
    } finally {
        jobs.forEach((job) => job.cancel());
        clock.mockRestore();
    }
});

test('hybrid shared box SH matches the CPU blend, preserves donors and clears stale local contributions', () => {
    const data = new LightProbesData();
    data.updateProbes([new Vec3(), new Vec3(4, 0, 0), new Vec3(0, 4, 0), new Vec3(0, 0, 4)]);
    data.updateTetrahedrons();
    const field = Float32Array.from({ length: 4 * 27 }, (_, i) => Math.sin(i));
    data.setRuntimeCoefficients(field);
    data.setRuntimeMovableVisibility((_index, point) => point.x > 0.6);
    const matrix = new Mat4();
    const shape = makeNeuralBoxSamples(new geometry.AABB(1, 1, 1, 0.5, 0.5, 0.5), matrix)!;
    const base = new NeuralSurfaceProbeSamples(data, matrix, shape);
    const local = { weight: 0.43, coefficients: Float32Array.from({ length: 6 * 27 }, (_, i) => Math.cos(i)) };
    const receiver = { revision: 1, result: local as typeof local | null, release: jest.fn() };
    jest.spyOn(data, 'registerLocalBoxReceiver').mockReturnValue(receiver);
    const mixed = new NeuralSurfaceProbeSamples(data, matrix, shape);
    const target = new Float32Array(mixed.buffer.byteLength / 4);
    const upload = jest.fn((src: ArrayBuffer, size: number) => target.set(new Float32Array(src, 0, size / 4)));
    const device = { gfxAPI: API.WEBGL2 } as Device;
    const buffer = { update: upload } as unknown as Buffer;
    base.update(0.25);
    mixed.update(0.25);
    const reference = mixed.values.slice();
    mixed.uploadSharedLayout(device, buffer, 0.25);
    expect(mixed.needsSharedLocalUpload(0.25)).toBe(false);
    expect(mixed.needsSharedLocalUpload(0.5)).toBe(true);
    for (let site = 0; site < 6; ++site) {
        const start = 8 + site * UBOSHEnum.COUNT;
        const weight = target[start + UBOSHEnum.COUNT - 1];
        expect(weight).toBeCloseTo(local.weight);
        for (let i = start; i < start + UBOSHEnum.COUNT - 1; ++i) {
            expect(base.values[i] * (1 - weight) + target[i] * weight).toBeCloseTo(reference[i], 5);
        }
    }
    const tail = target.slice(UBONeuralSurfaceSH.PROBE_INDICES_OFFSET);
    data.setRuntimeCoefficients(field.fill(0.5));
    expect(mixed.needsSharedLocalUpload(0.25)).toBe(false);
    receiver.result = null;
    ++receiver.revision;
    expect(mixed.needsSharedLocalUpload(0.25)).toBe(true);
    mixed.uploadSharedLocal(device, buffer, 0.25);
    expect(upload.mock.calls[1][1]).toBe((8 + 6 * UBOSHEnum.COUNT) * 4);
    expect(target.slice(8, 8 + 6 * UBOSHEnum.COUNT).every((v) => v === 0)).toBe(true);
    expect(target.slice(UBONeuralSurfaceSH.PROBE_INDICES_OFFSET)).toEqual(tail);
    mixed.dispose();
    base.dispose();
    expect(receiver.release).toHaveBeenCalledTimes(1);
});
