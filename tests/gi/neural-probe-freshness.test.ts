import { webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';
import { NeuralProbeTrainingQuality, NeuralProbeVolume } from '../../cocos/gi/light-probe/neural-probe-volume';
import { sceneModelKeys } from '../../cocos/gi/light-probe/neural/cache';
import type { ProbeLightKind, ProbePlacement, ProbeSceneSnapshot } from '../../cocos/gi/light-probe/runtime/types';

beforeAll(() => {
    globalThis.TextEncoder ??= TextEncoder;
});

test('bound models detect changes to the geometry and material used for training', async () => {
    const placement: ProbePlacement = { min: [-1, -1, -1], max: [1, 1, 1], count: 8 };
    const snapshot: ProbeSceneSnapshot = {
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        albedos: new Float32Array([0.6, 0.6, 0.6]),
        twoSided: new Uint8Array([0]),
        lightDomain: { min: [-1, -1, -1], max: [1, 1, 1] },
    };
    const volume = new NeuralProbeVolume();
    const digest = async (kinds: readonly ProbeLightKind[]): Promise<[ProbeLightKind, string][]> => (
        Array.from(await sceneModelKeys(snapshot, placement, kinds, webcrypto.subtle as SubtleCrypto))
    );
    const capture = jest.spyOn(volume, 'getTrainingSourceKeys').mockImplementation(digest);
    const [[, sourceKey]] = await digest(['omni']);
    const models = new Map<ProbeLightKind, { sourceKey?: string }>([['omni', { sourceKey }]]);

    await expect(volume.checkTrainingSources(models)).resolves.toBe('current');
    snapshot.positions[0] = 0.25;
    await expect(volume.checkTrainingSources(models)).resolves.toBe('stale');
    snapshot.positions[0] = 0;
    snapshot.albedos[1] = 0.2;
    await expect(volume.checkTrainingSources(models)).resolves.toBe('stale');
    snapshot.albedos[1] = 0.6;
    await expect(volume.checkTrainingSources(models)).resolves.toBe('current');

    capture.mockClear();
    await expect(volume.checkTrainingSources(new Map([['omni', {}]]))).resolves.toBe('unverified');
    expect(capture).not.toHaveBeenCalled();

    // The configuration used for a real capture must match the recipe sent to the Worker.
    capture.mockRestore();
    jest.spyOn(volume, 'getProbePlacement').mockReturnValue(placement);
    jest.spyOn(volume, 'captureScene').mockResolvedValue({ snapshot } as Awaited<ReturnType<NeuralProbeVolume['captureScene']>>);
    const subtle = webcrypto.subtle as SubtleCrypto;
    await expect(volume.checkTrainingSources(models, subtle)).resolves.toBe('current');
    volume.trainingQuality = NeuralProbeTrainingQuality.Detailed;
    expect(volume.getTrainingRecipes().omni).toMatchObject({ trainingCount: 1024, adaptiveSampling: true });
    await expect(volume.checkTrainingSources(models, subtle)).resolves.toBe('stale');
    volume.trainingQuality = NeuralProbeTrainingQuality.Auto;
    volume.maxTrainingPoses = 320;
    expect(volume.getTrainingRecipes().omni).toMatchObject({ trainingCount: 320, adaptiveSampling: true });
    await expect(volume.checkTrainingSources(models, subtle)).resolves.toBe('stale');
});
