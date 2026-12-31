import { webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';
import { Vec3, Vec4 } from '../../cocos/core';
import { createCPUProbeInference } from '../../cocos/gi/light-probe/neural/cpu-inference';
import { director, Director } from '../../cocos/game/director';
import { SphereLight } from '../../cocos/3d/lights/sphere-light-component';
import { SpotLight } from '../../cocos/3d/lights/spot-light-component';
import assetManager from '../../cocos/asset/asset-manager/asset-manager';
import JsonAsset from '../../cocos/asset/assets/json-asset';
import { BufferAsset } from '../../cocos/asset/assets/buffer-asset';
import { Node } from '../../cocos/scene-graph/node';
import { Scene } from '../../cocos/scene-graph/scene';
import { NeuralProbeVolume } from '../../cocos/gi/light-probe/neural-probe-volume';
import type { NeuralSceneCapture } from '../../cocos/gi/light-probe/neural-scene';
import type { LightProbesData } from '../../cocos/gi/light-probe/light-probe';
import * as dynamicBounce from '../../cocos/gi/light-probe/neural/dynamic-bounce';
import * as cache from '../../cocos/gi/light-probe/neural/cache';
import { NeuralProbeSurfaceQuality, ProbeLocalReceivers } from '../../cocos/gi/light-probe/receivers/local-receivers';
import { captureWarns } from '../utils/log-capture';
import { mockEnv } from '../utils/mock-cc-env';
import * as probeWorker from '../../cocos/gi/light-probe/runtime/probe-worker';
import { createProbeInference } from '../../cocos/gi/light-probe/neural/inference';
import { createNeuralProbeController } from '../../cocos/gi/light-probe/neural/controller';
import { prepareReceiverVisibility } from '../../cocos/gi/light-probe/receivers/receiver-visibility';
import type { NeuralProbeController } from '../../cocos/gi/light-probe/neural/controller';
import { saveProbeModelsInCreator } from '../../cocos/gi/light-probe/neural/creator-preview';
import * as modelAssets from '../../cocos/gi/light-probe/neural/model-asset';
import * as binaryCodec from '../../cocos/gi/light-probe/neural/model-binary';
import { deserializeProbeModels, readSavedProbeLayout, serializeProbeModels, serializeProbeModelsBinary } from '../../cocos/gi/light-probe/neural/model-asset';
import type { ProbeModel, ProbeSceneSnapshot } from '../../cocos/gi/light-probe/runtime/types';
import { neuralProbeModelFormat, neuralProbeSpotModelFormat } from '../../cocos/gi/light-probe/neural/worker-source';

jest.mock('internal:constants', () => ({ ...jest.requireActual('internal:constants'), PREVIEW: true, JSB: false }));
jest.mock('../../cocos/gi/light-probe/runtime/probe-worker', () => ({ ...jest.requireActual('../../cocos/gi/light-probe/runtime/probe-worker') }));
jest.mock('../../cocos/gi/light-probe/neural/creator-preview', () => ({
    isLocalCreatorPreview: () => true,
    saveProbeModelsInCreator: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../cocos/gi/light-probe/neural/inference', () => ({
    probeInferenceBatchSize: 64,
    createProbeInference: jest.fn((model: ProbeModel) => ({
        backend: 'cpu',
        run: jest.fn((inputs: unknown[]) => Promise.resolve(inputs.map(() => new Float32Array(model.layers[3])))),
        destroy: jest.fn(),
    })),
}));

let controller: NeuralProbeController | undefined;
let previousCrypto: PropertyDescriptor | undefined;
beforeAll(() => {
    globalThis.TextEncoder ??= TextEncoder;
    previousCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
});

afterEach(() => {
    controller?.dispose();
    controller = undefined;
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
});

afterAll(() => {
    if (previousCrypto) Object.defineProperty(globalThis, 'crypto', previousCrypto);
    else Reflect.deleteProperty(globalThis, 'crypto');
});

test('only model occlusion sends a copy of the geometry prefix, preserving the original cache for baking', () => {
    const volume = new NeuralProbeVolume();
    const asset = new BufferAsset();
    const bytes = new ArrayBuffer(512);
    const header = new DataView(bytes);
    header.setUint32(0, 0x4353504e, true);
    header.setUint32(4, 5, true);
    header.setUint32(20, 128, true);
    asset._nativeAsset = bytes;
    volume.surfaceCacheAsset = asset;
    expect(volume.copySurfaceCacheBytes(false, true)).toBeUndefined();
    const prefix = volume.copySurfaceCacheBytes(true, true)!;
    expect(prefix.byteLength).toBe(128);
    new Uint8Array(prefix).fill(0);
    expect(header.getUint32(4, true)).toBe(5);
    expect(volume.copySurfaceCacheBytes(true)!.byteLength).toBe(512);
    header.setUint32(20, 513, true);
    expect(volume.copySurfaceCacheBytes(true, true)).toBeUndefined();
    header.setUint32(4, 4, true);
    expect(volume.copySurfaceCacheBytes(true, true)!.byteLength).toBe(512);
});

test('Creator preview still asks the Worker for precomputed receiver visibility', async () => {
    const asset = new BufferAsset();
    const bytes = new ArrayBuffer(16);
    const header = new DataView(bytes);
    header.setUint32(0, 0x5253504e, true);
    header.setUint32(4, 4, true);
    asset._nativeAsset = bytes;
    const client = { decodeReceiverVisibilityCache: jest.fn().mockResolvedValue(undefined) };
    const occluders = {
        bounds: new Float32Array([-1, -1, 3, 1, 1, 3]),
        links: new Int32Array([0, 1, -1, -1]),
        triangles: new Float32Array([-1, -1, 3, 2, 0, 0, 1, 2, 0]),
        surfaceBias: 0.001,
    };
    await prepareReceiverVisibility([], { occluders }, client, asset, () => true);
    expect(client.decodeReceiverVisibilityCache).toHaveBeenCalledWith(bytes);
    asset.destroy();
});

function mockTrainingWorkers () {
    let started: (worker: MockWorker) => void = () => {};
    class MockWorker {
        public onmessage?: (event: { data: unknown }) => void;
        public postMessage = jest.fn();
        public terminate = jest.fn();

        constructor () {
            started(this);
        }

        public complete (artifact: ProbeModel, sampleCache?: unknown): void {
            this.onmessage?.({ data: { type: 'result', artifact, sampleCache } });
        }

        public fail (message: string): void {
            this.onmessage?.({ data: { type: 'error', message } });
        }
    }

    const restoreGlobals = [
        { target: globalThis, key: 'Worker', value: MockWorker },
        { target: URL, key: 'createObjectURL', value: () => 'blob:scene-view-training-test' },
        { target: URL, key: 'revokeObjectURL', value: () => {} },
    ].map(({ target, key, value }) => {
        const previous = Object.getOwnPropertyDescriptor(target, key);
        Object.defineProperty(target, key, { value, configurable: true });
        return () => {
            if (previous) Object.defineProperty(target, key, previous);
            else Reflect.deleteProperty(target, key);
        };
    });
    return {
        next: () => new Promise<MockWorker>((resolve) => { started = resolve; }),
        restore: () => restoreGlobals.forEach((restore) => restore()),
    };
}

async function fixture () {
    const scene = new Scene('comparison');
    Object.defineProperty(scene, 'uuid', { value: 'test-scene-uuid' });
    const volumeNode = new Node('volume');
    const lightNode = new Node('light');
    const cameraNode = new Node('camera');
    scene.addChild(volumeNode);
    scene.addChild(lightNode);
    scene.addChild(cameraNode);
    // Constructing a Scene in isolation does not run the Director's scene activation.
    Object.defineProperty(volumeNode, 'scene', { value: scene });
    Object.defineProperty(lightNode, 'scene', { value: scene });
    const volume = volumeNode.addComponent(NeuralProbeVolume);
    const light = lightNode.addComponent(SphereLight);
    volume.lights = [light];
    volume.autoTrain = false;
    volume.probeCount = 8;
    const snapshot: ProbeSceneSnapshot = {
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        albedos: new Float32Array([0.6, 0.6, 0.6]),
        twoSided: new Uint8Array([0]),
        lightDomain: volume.getLightDomain(),
    };
    const placement = volume.getProbePlacement();
    const sourceKeyFor = async (input: ProbeSceneSnapshot): Promise<string> => (
        (await cache.sceneModelKeys(input, placement, ['omni'])).get('omni')!
    );
    const outputWidth = volume.probeCount * 27;
    const makeModel = (sourceKey: string): ProbeModel => ({
        format: neuralProbeModelFormat,
        activation: 'tanh',
        output: 'incident-radiance-sh-rgb',
        sourceKey,
        weights: new Float32Array(18 * (3 + 1) + (18 + outputWidth) * 19),
        layers: [3, 18, 18, outputWidth],
        probeCount: volume.probeCount,
        probeStride: 27,
        inputCenter: [0, 0, 0],
        inputScale: [1, 1, 1],
        lightDomain: snapshot.lightDomain,
        placement: {
            positions: [-1, 1].flatMap(x => [-1, 1].flatMap(y => [-1, 1].map(z => [x, y, z] as [number, number, number]))),
            placementMs: 0,
            stats: { candidates: 8, pilotCount: 1, validation: 1, learnedError: 0, baselineError: 0 },
        },
        training: { samples: 1, heldout: 1, epochs: 1, patchCount: 1 },
        geometry: { triangles: 1, patches: 1 },
        validation: [{ position: [0, 0, 0], expected: new Float32Array(outputWidth) }],
        metrics: { heldoutRelativeL2: 0, heldoutDiffuseRelativeL2: 0 },
        timings: { proxyMs: 0, transportMs: 0, teacherMs: 0, fitMs: 0, totalMs: 0 },
    });
    const asset = new JsonAsset();
    asset.json = serializeProbeModels([makeModel(await sourceKeyFor(snapshot))]);
    volume.modelAsset = asset;

    const capture = jest.spyOn(volume, 'captureScene').mockResolvedValue({
        snapshot, diagnostics: { sourceTriangles: 1 },
    } as NeuralSceneCapture);
    const clear = jest.spyOn(volume, 'clearRuntimeProbeField');
    const apply = jest.spyOn(volume, 'applyPositions').mockReturnValue({
        setRuntimeCoefficients: jest.fn(),
    } as unknown as LightProbesData);
    const read = jest.spyOn(cache, 'readModel').mockResolvedValue(null);
    const state = createNeuralProbeController(volume);
    controller = state;
    return { volume, state, snapshot, sourceKeyFor, makeModel, capture, clear, apply, read, light, lightNode, cameraNode };
}

test('binary startup never requests a JSON view and old scripts can restore the exact binding', async () => {
    const { volume, sourceKeyFor, snapshot, makeModel, apply } = await fixture();
    const legacy = volume.modelAsset!;
    const model = makeModel(await sourceKeyFor(snapshot));
    const file = new BufferAsset('test-model');
    file._uuid = 'fixture-bin';
    file._nativeAsset = serializeProbeModelsBinary([model]);
    volume.modelFile = file;
    const convert = jest.spyOn(modelAssets, 'binaryProbeJSON');
    const scenePreview = createNeuralProbeController(volume, jest.fn());
    controller = scenePreview;
    await scenePreview.start();
    expect(scenePreview.state.phase).toBe('ready');
    expect(scenePreview.state.modelSource).toBe('asset');
    expect(scenePreview.state.trainingRuns).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);

    const view = volume.modelAsset!;
    expect(view).toBeInstanceOf(JsonAsset);
    expect(view.uuid).toBe(file.uuid);
    expect(view.name).toBe(file.name);
    expect(convert).not.toHaveBeenCalled();
    const unpack = jest.spyOn(binaryCodec, 'decodeProbeBinary');
    expect(view.json.models[0].placement.positions).toEqual(model.placement.positions);
    expect(unpack).not.toHaveBeenCalled();
    expect(view.json).toEqual(legacy.json);
    expect(JSON.stringify(view.json)).toEqual(JSON.stringify(legacy.json));
    expect(unpack).toHaveBeenCalledTimes(1);
    expect(volume.modelAsset!.json).toBe(view.json);
    expect(convert).toHaveBeenCalledTimes(1);

    volume.modelAsset = null;
    expect(volume.modelFile).toBeNull();
    volume.modelAsset = legacy;
    expect(volume.modelFile).toBe(legacy);
    volume.modelAsset = view;
    expect(volume.modelFile).toBe(file);
    expect(volume.modelAsset).toBe(view);
    model.weights[0] = 4;
    file._nativeAsset = serializeProbeModelsBinary([model]);
    expect(view.json).toEqual(serializeProbeModels([model]));
    expect(convert).toHaveBeenCalledTimes(2);
});

test.each([
    ['db://assets/NeuralProbeModels/old.json', 'db://assets/Maps/Cave/NeuralProbeModels'],
    ['db://assets/Shared/GI/old.json', 'db://assets/Shared/GI'],
])('Scene View updates %s only on Save and rolls back a rejected save', async (oldUrl, folder) => {
    const { volume } = await fixture();
    const previous = volume.modelFile!;
    previous._uuid = 'old-model';
    const scenePreview = createNeuralProbeController(volume, jest.fn());
    controller = scenePreview;
    await scenePreview.start();
    const flags = jest.requireMock('internal:constants');
    const oldFlag = flags.EDITOR_NOT_IN_PREVIEW;
    const scene = volume.node.scene!;
    const facade = { modeName: 'general' };
    const saved: NeuralProbeVolume['modelFile'][] = [];
    let accepted = false;
    const manager = {
        getCurrentFacade: () => facade,
        async saveScene () { saved.push(volume.modelFile); return accepted; },
    };
    const file = new BufferAsset();
    file._uuid = 'saved-model';
    let imported = false;
    const request = async (_pkg: string, operation: string, url: string, content: Uint8Array) => {
        if (url === scene.uuid) return { url: 'db://assets/Maps/Cave/test.scene' };
        if (url === previous.uuid) return { url: oldUrl };
        if (url === folder) return {};
        if (operation === 'query-asset-info') return imported ? file : null;
        expect(url.startsWith(`${folder}/scene-view-`)).toBe(true);
        expect(url.endsWith('.bin')).toBe(true);
        expect(Buffer.isBuffer(content)).toBe(true);
        file._nativeAsset = Uint8Array.from(content).buffer;
        imported = true;
        return file;
    };
    const restore = [
        { host: globalThis, key: 'Editor', value: { Message: { request } } },
        { host: globalThis, key: 'cce', value: { SceneFacadeManager: manager } },
        { host: assetManager, key: 'loadAny', value: (_uuid: string, done: (err: null, asset: BufferAsset) => void) => done(null, file) },
    ].map(({ host, key, value }) => {
        const descriptor = Object.getOwnPropertyDescriptor(host, key);
        Object.defineProperty(host, key, { value, configurable: true });
        return () => descriptor ? Object.defineProperty(host, key, descriptor) : Reflect.deleteProperty(host, key);
    });
    try {
        flags.EDITOR_NOT_IN_PREVIEW = true;
        jest.spyOn(director, 'getScene').mockReturnValue(scene);
        const preview = volume as unknown as {
            stageEditorModelSave(controller: NeuralProbeController, models: undefined, asset: typeof previous, current: () => boolean): boolean;
        };
        expect(preview.stageEditorModelSave(scenePreview, undefined, previous, () => true)).toBe(true);
        expect(imported).toBe(false);
        expect(await manager.saveScene()).toBe(false);
        expect(saved[0]).toBe(file);
        expect(volume.modelFile).toBe(previous);
        expect(volume.getModelPreviewStatus().pendingSave).toBe(true);
        accepted = true;
        expect(await manager.saveScene()).toBe(true);
        expect(volume.modelFile).toBe(file);
        expect(volume.getModelPreviewStatus().pendingSave).toBe(false);
        expect(volume.modelAsset!.json).toMatchObject({ owner: { sceneUuid: scene.uuid, componentUuid: volume.uuid } });
    } finally {
        flags.EDITOR_NOT_IN_PREVIEW = oldFlag;
        restore.forEach((f) => f());
    }
});

test('scene save bakes the bound model positions before a different requested probe count is trained', async () => {
    const { volume } = await fixture();
    Object.defineProperty(volume, 'enabledInHierarchy', { value: true });
    const saved = volume.modelAsset!.json;
    const positions = saved.models[0].placement.positions;
    volume.probeCount = 128;
    const { min, max } = volume.getProbePlacement();
    expect(readSavedProbeLayout(saved, { min, max }, volume.getLightDomain())).toEqual(positions);
    expect(() => readSavedProbeLayout(saved, { min, max: [Infinity, max[1], max[2]] }, volume.getLightDomain())).toThrow();
    expect(() => readSavedProbeLayout(saved, { min: [0, min[1], min[2]], max }, volume.getLightDomain())).toThrow();
    expect(() => readSavedProbeLayout(saved, { min, max }, { min, max: [max[0] + 1, max[1], max[2]] })).toThrow();

    const workers = mockTrainingWorkers();
    try {
        const next = workers.next();
        const pending = volume.bakeSurfaceCache();
        const worker = await Promise.race([next, pending.then(() => { throw Error('Surface Cache Worker not started'); })]);
        const [request] = worker.postMessage.mock.calls[0];
        expect(request).toMatchObject({ type: 'geometry-guide-bake-surface-cache', positions });
        const statistics = { bvhHits: 0, probeHits: 0, planarHits: 0, entryCount: positions.length, pathBytes: 0 };
        worker.onmessage?.({ data: { id: request.id, type: 'geometry-guide-surface-cache-ready', cache: null, statistics } });
        await expect(pending).resolves.toMatchObject({ statistics });
        expect(volume.probeCount).toBe(128);
    } finally {
        workers.restore();
    }
});

describe('runtime binding', () => {
    const flags = jest.requireMock('internal:constants');
    const preview = flags.PREVIEW;
    beforeEach(() => { flags.PREVIEW = false; });
    afterEach(() => { flags.PREVIEW = preview; });
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    test('a component started without auto training accepts its first model after startup', async () => {
        const { volume, apply, capture } = await fixture();
        const file = volume.modelFile;
        volume.modelFile = null;
        Object.defineProperty(volume, 'enabledInHierarchy', { value: true });
        try {
            volume['start']();
            volume['update']();
            director.emit(Director.EVENT_AFTER_DRAW);
            expect(apply).not.toHaveBeenCalled();
            volume.modelFile = file;
            volume['update']();
            director.emit(Director.EVENT_AFTER_DRAW);
            await settle();
            expect(volume.runtimeState?.phase).toBe('ready');
            expect(apply).toHaveBeenCalledTimes(1);
            expect(capture).not.toHaveBeenCalled();
        } finally {
            volume['onDisable']();
        }
    });

    test('swaps once per final binding or data reference, then detaches through the legacy setter', async () => {
        const { volume, state, snapshot, sourceKeyFor, makeModel, apply, clear, capture } = await fixture();
        await state.start();
        const model = makeModel(await sourceKeyFor(snapshot));
        model.weights[0] = 4;
        const file = new BufferAsset();
        file._nativeAsset = serializeProbeModelsBinary([model]);
        volume.modelFile = null;
        volume.modelFile = file;
        state.update();
        state.update();
        await settle();
        expect(state.state.model?.weights[0]).toBe(4);
        expect(apply).toHaveBeenCalledTimes(2);
        expect(clear).not.toHaveBeenCalled();
        model.weights[0] = 7;
        file._nativeAsset = serializeProbeModelsBinary([model]);
        state.update();
        await settle();
        expect(state.state.model?.weights[0]).toBe(7);
        volume.modelAsset = null;
        state.update();
        state.update();
        expect(clear).toHaveBeenCalledTimes(1);
        expect(state.state.phase).toBe('idle');
        expect(state.state.model).toBeUndefined();
        expect(state.state.models).toBeUndefined();
        expect(state.state.modelSource).toBeUndefined();
        expect(capture).not.toHaveBeenCalled();
    });

    test('a binary to JSON swap updates interpolated SH without a dark frame and still responds to light motion', async () => {
        const { volume, state, snapshot, sourceKeyFor, makeModel, apply, lightNode, light } = await fixture();
        apply.mockRestore();
        Object.defineProperty(light, 'enabledInHierarchy', { value: true });
        const create = createProbeInference as jest.MockedFunction<typeof createProbeInference>;
        create.mockImplementationOnce(createCPUProbeInference).mockImplementationOnce(createCPUProbeInference);
        const key = await sourceKeyFor(snapshot);
        const make = (gain: number): ProbeModel => {
            const m = makeModel(key);
            // Route X through one neuron in each hidden layer to the red DC coefficient of every probe.
            const [inputs, first, second, outputs] = m.layers;
            const layer2 = (inputs + 1) * first;
            const output = layer2 + (first + 1) * second;
            m.weights[0] = m.weights[layer2] = 1;
            for (let i = 0; i < outputs; i += m.probeStride) {
                m.weights[output + i * second] = gain;
                m.weights[output + outputs * second + i] = gain;
                m.validation[0].expected[i] = gain;
            }
            return m;
        };
        const position = new Vec3();
        const field = (): LightProbesData | undefined => volume.node.scene!.globals.lightProbeInfo.findNeuralProbeField(position)?.data;
        const sample = (): number => {
            const weights = new Vec4();
            const data = field()!;
            const coefficients: Vec3[] = [];
            const index = data.getInterpolationWeights(position, 0, weights);
            expect(data.getInterpolationSHCoefficients(index, weights, coefficients)).toBe(true);
            return coefficients[0].x;
        };
        const binary = new BufferAsset();
        binary._nativeAsset = serializeProbeModelsBinary([make(0.01)]);
        volume.modelFile = binary;
        await state.start();
        const initial = sample();
        expect(initial).toBeGreaterThan(0);
        const replacement = new JsonAsset();
        replacement.json = serializeProbeModels([make(0.02)]);
        volume.modelAsset = replacement;
        state.update();
        expect(sample()).toBe(initial);
        await settle();
        expect(sample() / initial).toBeCloseTo(2, 5);
        lightNode.setPosition(0.25, 0, 0);
        state.update();
        await settle();
        expect(sample()).toBeGreaterThan(2 * initial);
        volume.modelAsset = null;
        state.update();
        expect(field()).toBeFalsy();
    });

    test('a replacement with finite per-lamp outputs but overflowing combined SH keeps the registered field', async () => {
        const { volume, state, snapshot, sourceKeyFor, makeModel, apply, light, lightNode } = await fixture();
        apply.mockRestore();
        const second = new Node('second');
        lightNode.scene!.addChild(second);
        Object.defineProperty(second, 'scene', { value: lightNode.scene });
        volume.lights = [light, second.addComponent(SphereLight)];
        for (const lamp of volume.lights) {
            Object.defineProperty(lamp, 'enabledInHierarchy', { value: true });
            jest.spyOn(lamp as SphereLight, 'luminousFlux', 'get').mockReturnValue(100);
        }
        volume.matchSceneExposure = false;
        const create = createProbeInference as jest.MockedFunction<typeof createProbeInference>;
        create.mockImplementationOnce(createCPUProbeInference).mockImplementationOnce(createCPUProbeInference);
        const model = makeModel(await sourceKeyFor(snapshot));
        const bind = (dc: number): void => {
            model.weights[model.weights.length - model.layers[3]] = dc;
            const file = new BufferAsset();
            file._nativeAsset = serializeProbeModelsBinary([model]);
            volume.modelFile = file;
        };
        bind(0.1);
        await state.start();
        const field = (): LightProbesData | undefined => volume.node.scene!.globals.lightProbeInfo.findNeuralProbeField(new Vec3())?.data;
        const original = field();
        expect(original?.hasRuntimeCoefficients).toBe(true);
        expect(state.getContributingLights()).toHaveLength(2);
        // Each 100-lumen lamp contributes 2e38 to the red DC term, only the Float32 sum overflows.
        bind(1e38);
        state.update();
        await settle();
        expect(state.state.error).toMatch(/finite/);
        expect(field()).toBe(original);
        expect(state.getContributingLights()).toHaveLength(2);
        volume.modelFile = null;
        state.update();
    });

    test('ignores a superseded load even before the next component tick', async () => {
        const { volume, state, snapshot, sourceKeyFor, makeModel, apply, clear } = await fixture();
        await state.start();
        const file = new JsonAsset();
        const model = makeModel(await sourceKeyFor(snapshot));
        file.json = serializeProbeModels([model]);
        volume.modelAsset = file;
        state.update();
        model.weights[0] = 9;
        file.json = serializeProbeModels([model]);
        await settle();
        expect(apply).toHaveBeenCalledTimes(1);
        state.update();
        await settle();
        expect(apply).toHaveBeenCalledTimes(2);
        expect(state.state.model?.weights[0]).toBe(9);
        expect(clear).not.toHaveBeenCalled();
    });

    test('a pending first inference cannot publish after unbinding or destroy the new field', async () => {
        const { volume, state, apply, clear, light } = await fixture();
        Object.defineProperty(light, 'enabledInHierarchy', { value: true });
        jest.spyOn(light, 'luminousFlux', 'get').mockReturnValue(100);
        const file = volume.modelAsset!;
        await state.start();
        let finish!: (values: Float32Array[]) => void;
        const pending = new Promise<Float32Array[]>((resolve) => { finish = resolve; });
        const obsolete = { backend: 'webgpu' as const, run: jest.fn(() => pending), destroy: jest.fn() };
        (createProbeInference as jest.MockedFunction<typeof createProbeInference>).mockReturnValueOnce(obsolete);
        const next = new JsonAsset();
        next.json = file.json;
        volume.modelFile = next;
        state.update();
        await settle();
        expect(obsolete.run).toHaveBeenCalledTimes(1);
        expect(clear).not.toHaveBeenCalled();
        expect(state.getContributingLights()).toEqual([light]);
        volume.modelFile = null;
        state.update();
        expect(state.getContributingLights()).toEqual([]);
        volume.modelFile = file;
        state.update();
        await settle();
        finish([new Float32Array(volume.probeCount * 27)]);
        await settle();
        expect(obsolete.destroy).toHaveBeenCalledTimes(1);
        expect(clear).toHaveBeenCalledTimes(1);
        expect(apply).toHaveBeenCalledTimes(2);
        expect(state.state.phase).toBe('ready');
    });

    test.each([true, false])('an invalid replacement retains the last field and reports the failure once (preview %s)', async (inPreview) => {
        const { volume, state, apply, clear } = await fixture();
        await state.start();
        flags.PREVIEW = inPreview;
        const original = state.state.model;
        const parse = jest.spyOn(modelAssets, 'deserializeProbeModels');
        volume.modelFile = new JsonAsset();
        state.update();
        await settle();
        state.update();
        await settle();
        expect(parse).toHaveBeenCalledTimes(1);
        expect(state.state.error).toBeTruthy();
        expect(state.state.modelNotice).toContain('Keeping the last active lighting');
        expect(state.state.model).toBe(original);
        expect(clear).not.toHaveBeenCalled();
        expect(apply).toHaveBeenCalledTimes(1);
    });

    test('preview distinguishes a stale replacement from a change that invalidates both fields', async () => {
        const { volume, state, clear, makeModel, snapshot, sourceKeyFor } = await fixture();
        await state.start();
        const previous = state.state.model;
        flags.PREVIEW = true;
        const key = await sourceKeyFor(snapshot);
        const keys = jest.spyOn(cache, 'sceneModelKeys').mockResolvedValue(new Map([['omni', key]]));
        const foreign = new JsonAsset();
        foreign.json = serializeProbeModels([makeModel('f'.repeat(64))]);
        volume.modelFile = foreign;
        state.update();
        await settle();
        expect(state.state.phase).toBe('stale');
        expect(state.state.model).toBe(previous);
        expect(clear).not.toHaveBeenCalled();
        keys.mockResolvedValue(new Map([['omni', 'a'.repeat(64)]]));
        await state.start();
        expect(state.state.model).toBeUndefined();
        expect(clear).toHaveBeenCalledTimes(1);
    });

    test('unbinding with auto training uses the normal cache and does not reload it on each tick', async () => {
        const { volume, state, snapshot, sourceKeyFor, makeModel, read, clear } = await fixture();
        await state.start();
        volume.autoTrain = true;
        const key = await sourceKeyFor(snapshot);
        jest.spyOn(cache, 'sceneModelKeys').mockResolvedValue(new Map([['omni', key]]));
        read.mockResolvedValue(makeModel(key));
        volume.modelFile = null;
        state.update();
        expect(clear).toHaveBeenCalledTimes(1);
        await settle();
        state.update();
        await settle();
        expect(read).toHaveBeenCalledTimes(1);
        expect(state.state.modelSource).toBe('cache');
    });
});

test('Scene View automatic startup only runs a bound model', async () => {
    const { volume, capture, apply, read } = await fixture();
    volume.autoTrain = true;
    volume.autoRetrainOnEdit = true;
    const bound = volume.modelAsset;
    volume.modelAsset = null;
    const repaint = jest.fn();
    const scenePreview = createNeuralProbeController(volume, repaint);
    controller = scenePreview;

    await scenePreview.start();
    expect(scenePreview.state.phase).toBe('idle');
    volume.modelAsset = bound;
    await scenePreview.start(true);
    expect(scenePreview.state.phase).toBe('idle');
    await scenePreview.start();

    expect(scenePreview.state.phase).toBe('ready');
    expect(scenePreview.state.modelSource).toBe('asset');
    expect(scenePreview.state.trainingRuns).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(repaint).toHaveBeenCalledTimes(1);
    expect(capture).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(saveProbeModelsInCreator).not.toHaveBeenCalled();
});

test('Scene View can explicitly train its first model and leave it in memory for scene save', async () => {
    const { volume, snapshot, sourceKeyFor, makeModel, apply, light } = await fixture();
    Object.defineProperty(light, 'enabledInHierarchy', { value: true });
    jest.spyOn(light, 'luminousFlux', 'get').mockReturnValue(100);
    volume.modelAsset = null;
    const scenePreview = createNeuralProbeController(volume, jest.fn());
    controller = scenePreview;
    const workers = mockTrainingWorkers();
    const artifact = makeModel(await sourceKeyFor(snapshot));
    artifact.weights[artifact.weights.length - artifact.layers[3]] = 0.3;
    jest.spyOn(cache, 'readTrainingSamples').mockResolvedValue(undefined);
    const write = jest.spyOn(cache, 'writeModel').mockResolvedValue(undefined);
    try {
        const next = workers.next();
        const train = scenePreview.refreshEditorTraining(() => true, () => true, true);
        const worker = await Promise.race([next, train.then(() => { throw Error(scenePreview.state.error); })]);
        expect(apply).not.toHaveBeenCalled();
        worker.complete(artifact);
        await train;

        expect(scenePreview.state.modelSource).toBe('trained');
        expect(scenePreview.state.trainingRuns).toBe(1);
        expect(apply.mock.calls[0][1]?.[0]).toBeGreaterThan(0);
        expect(volume.modelAsset).toBeNull();
        expect(write).not.toHaveBeenCalled();
        expect(saveProbeModelsInCreator).not.toHaveBeenCalled();
    } finally {
        workers.restore();
    }
});

test('compact model assets preserve the exact inference floats and reject malformed stored floats', async () => {
    const { volume, snapshot, sourceKeyFor, makeModel } = await fixture();
    const model = makeModel(await sourceKeyFor(snapshot));
    model.weights.set([-0, -0.3, Math.fround(2 ** -149), 1.7]);
    model.validation[0].expected.set([0.3, -0, -0.5]);
    const asset = serializeProbeModels([model]);
    const read = (value: unknown) => deserializeProbeModels(value, volume.getProbePlacement(), volume.getLightDomain());
    const loaded = read(asset).get('omni')!;
    expect(new Uint8Array(loaded.weights.buffer)).toEqual(new Uint8Array(model.weights.buffer));
    expect(new Uint8Array(loaded.validation[0].expected.buffer)).toEqual(new Uint8Array(model.validation[0].expected.buffer));
    expect(read({
        ...asset,
        format: 'cocos-neural-probe-models-v1',
        models: [{ ...asset.models[0], weights: Array.from(model.weights), validation: [{
            ...model.validation[0], expected: Array.from(model.validation[0].expected),
        }] }],
    }).get('omni')?.weights).toEqual(model.weights);
    asset.models[0].weights = `!${asset.models[0].weights.slice(1)}`;
    expect(() => read(asset)).toThrow('saved neural probe weights');
});

test.each(['MINIGAME', 'RUNTIME_BASED', 'WEB'])('explicit retraining with a configured light path on %s', async (platform) => {
    const { volume, state, lightNode, snapshot, sourceKeyFor, makeModel } = await fixture();
    Object.defineProperty(volume, 'enabledInHierarchy', { value: true });
    Object.defineProperty(volume, '_controller', { value: state });
    volume.trainingLightPath = [lightNode];
    await state.start();
    expect(state.state.modelSource).toBe('asset');

    // With no new samples the Web refinement must retain the saved model without starting a second training run.
    const artifact = makeModel(await sourceKeyFor(snapshot));
    let reply: (message: unknown) => void;
    const postMessage = jest.fn(() => reply({ type: 'result', artifact }));
    jest.spyOn(probeWorker, 'openProbeWorker').mockReturnValue({
        onMessage: (listener) => { reply = listener; }, onError: jest.fn(), terminate: jest.fn(), postMessage,
    });
    jest.spyOn(cache, 'readTrainingSamples').mockResolvedValue(undefined);
    jest.spyOn(cache, 'writeModel').mockResolvedValue(undefined);
    const flag = platform === 'WEB' ? undefined : mockEnv(platform, true);
    try {
        await volume.retrain();
        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(state.state.phase).toBe('ready');
        expect(state.state.modelSource).toBe(platform === 'WEB' ? 'asset' : 'trained');
        expect(state.state.refinement?.[0]?.accepted).toBe(platform === 'WEB' ? false : undefined);
    } finally {
        flag?.restore();
    }
});

test('light path keeps new labels and only activates a candidate that passes held-out validation', async () => {
    const { state, snapshot, sourceKeyFor, makeModel, apply } = await fixture();
    await state.start();
    const previous = state.state.model;
    const key = await sourceKeyFor(snapshot);
    const artifact = makeModel(key);
    artifact.training.reusedSamples = 640;
    artifact.training.newSamples = 3;
    artifact.training.previousHeldoutDiffuseRelativeL2 = 0.4;
    artifact.training.previousHeldoutDiffuseRmse = 0.001;
    artifact.metrics.heldoutDiffuseRelativeL2 = 0.6;
    artifact.metrics.heldoutDiffuseRmse = 0.002;
    const readSamples = jest.spyOn(cache, 'readTrainingSamples').mockResolvedValue(undefined);
    const writeSamples = jest.spyOn(cache, 'writeTrainingSamples').mockResolvedValue(undefined);
    const writeModel = jest.spyOn(cache, 'writeModel').mockResolvedValue(undefined);
    const workers = mockTrainingWorkers();
    try {
        const path = [[0, 0, 0], [1, 0, 0], [2, 0, 0]];
        const next = workers.next();
        const training = state.refineLightPath(new Map([['omni', path]]));
        const worker = await Promise.race([next, training.then(() => { throw Error(state.state.error); })]);
        expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            options: expect.objectContaining({ captureSamples: true, focusPoses: path, probePositions: previous?.placement.positions }),
        }), expect.any(Array));
        const corpus = { version: 1, lightKind: 'omni' };
        worker.complete(artifact, corpus);
        expect(await training).toBe(false);
        expect(readSamples).toHaveBeenCalledWith(key);
        expect(writeSamples).toHaveBeenCalledWith(key, corpus);
        expect(writeModel).not.toHaveBeenCalled();
        expect(apply).toHaveBeenCalledTimes(1);
        expect(state.state.model).toBe(previous);
        expect(state.state.phase).toBe('ready');
        expect(state.state.refinement?.[0]).toMatchObject({ accepted: false, newSamples: 3, reusedSamples: 640 });

        const replacement = {
            ...artifact,
            weights: artifact.weights.slice(),
            training: { ...artifact.training, reusedSamples: 643 },
            metrics: { ...artifact.metrics, heldoutDiffuseRelativeL2: 0.3, heldoutDiffuseRmse: 0.0007 },
        };
        replacement.weights[0] = 0.2;
        const nextRun = workers.next();
        const more = state.refineLightPath(new Map([['omni', [[-1, 0, 0]]]]));
        const nextWorker = await Promise.race([nextRun, more.then(() => { throw Error(state.state.error); })]);
        nextWorker.complete(replacement, corpus);
        expect(await more).toBe(true);
        expect(state.state.refinement?.[0]).toMatchObject({ accepted: true, reusedSamples: 643 });
        expect(state.state.model?.weights).toEqual(replacement.weights);
        expect(apply).toHaveBeenCalledTimes(2);
        expect(writeModel).toHaveBeenCalledTimes(1);
    } finally {
        workers.restore();
    }
});

test('Scene View keeps old lighting until a trained replacement can be published with initialized coefficients', async () => {
    const { volume, snapshot, sourceKeyFor, makeModel, apply, clear, capture, read, light } = await fixture();
    Object.defineProperty(light, 'enabledInHierarchy', { value: true });
    jest.spyOn(light, 'luminousFlux', 'get').mockReturnValue(100);
    const repaint = jest.fn();
    const scenePreview = createNeuralProbeController(volume, repaint);
    controller = scenePreview;
    await scenePreview.start();
    const asset = volume.modelAsset;
    const previous = scenePreview.state.model;
    expect(apply.mock.calls[0][1]).toBeInstanceOf(Float32Array);

    const workers = mockTrainingWorkers();
    const write = jest.spyOn(cache, 'writeModel').mockResolvedValue(undefined);
    try {
        await scenePreview.refreshEditorTraining(() => true);
        expect(capture).toHaveBeenCalledTimes(1);
        expect(scenePreview.state.trainingRuns).toBe(0);

        snapshot.positions[0] = 0.25;
        const key = await sourceKeyFor(snapshot);
        const artifact = makeModel(key);
        artifact.weights[artifact.weights.length - artifact.layers[3]] = 0.3;
        const next = workers.next();
        const refresh = scenePreview.refreshEditorTraining(() => true);
        const worker = await Promise.race([next, refresh.then(() => { throw Error(scenePreview.state.error); })]);
        expect(scenePreview.state.trainingRuns).toBe(1);
        expect(scenePreview.state.model).toBe(previous);
        expect(apply).toHaveBeenCalledTimes(1);
        expect(clear).not.toHaveBeenCalled();
        expect(repaint).toHaveBeenCalledTimes(2);
        worker.complete(artifact);
        await refresh;

        expect(scenePreview.state.phase).toBe('ready');
        expect(scenePreview.state.modelSource).toBe('trained');
        expect(scenePreview.state.model?.sourceKey).toBe(key);
        expect(apply).toHaveBeenCalledTimes(2);
        expect(apply.mock.calls[1][1]?.[0]).toBeGreaterThan(0);
        expect(repaint).toHaveBeenCalledTimes(3);
        expect(volume.modelAsset).toBe(asset);
        expect(clear).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(saveProbeModelsInCreator).not.toHaveBeenCalled();
    } finally {
        workers.restore();
    }
});

test('cancelled and superseded editor Worker results cannot displace the active model', async () => {
    const { volume, snapshot, sourceKeyFor, makeModel, apply, clear } = await fixture();
    const scenePreview = createNeuralProbeController(volume, jest.fn());
    controller = scenePreview;
    await scenePreview.start();
    const previous = scenePreview.state.model;
    snapshot.positions[0] = 0.5;
    const artifact = makeModel(await sourceKeyFor(snapshot));

    const workers = mockTrainingWorkers();
    try {
        const next = workers.next();
        const cancelled = scenePreview.refreshEditorTraining(() => true);
        const worker = await Promise.race([next, cancelled.then(() => { throw Error(scenePreview.state.error); })]);
        scenePreview.cancelEditorTraining();
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        worker.complete(artifact);
        await cancelled;
        expect(scenePreview.state.model).toBe(previous);
        expect(scenePreview.state.phase).toBe('ready');

        const confirm = jest.fn().mockReturnValue(false);
        const replacement = workers.next();
        const superseded = scenePreview.refreshEditorTraining(() => true, confirm);
        const replacementWorker = await Promise.race([replacement, superseded.then(() => { throw Error(scenePreview.state.error); })]);
        replacementWorker.complete(artifact);
        await superseded;
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(scenePreview.state.model).toBe(previous);
        expect(scenePreview.state.phase).toBe('ready');
        expect(apply).toHaveBeenCalledTimes(1);
        expect(clear).not.toHaveBeenCalled();
        expect(saveProbeModelsInCreator).not.toHaveBeenCalled();
    } finally {
        workers.restore();
    }
});

test('Scene View attempts a legacy omni recipe upgrade once while preserving the saved field on failure', async () => {
    const { volume, snapshot, sourceKeyFor, makeModel, capture, apply, clear, light } = await fixture();
    Object.defineProperty(light, 'enabledInHierarchy', { value: true });
    jest.spyOn(light, 'luminousFlux', 'get').mockReturnValue(100);
    const asset = volume.modelAsset!;
    const currentOptions = cache.trainingOptions.omni;
    let legacyKey: string;
    try {
        cache.trainingOptions.omni = { ...currentOptions, trainingCount: 320, epochs: 320 };
        legacyKey = await sourceKeyFor(snapshot);
    } finally {
        cache.trainingOptions.omni = currentOptions;
    }
    const legacyModel = makeModel(legacyKey);
    legacyModel.training = { ...legacyModel.training, samples: 320, epochs: 320 };
    const savedJSON = serializeProbeModels([legacyModel]);
    asset.json = savedJSON;

    const scenePreview = createNeuralProbeController(volume, jest.fn());
    controller = scenePreview;
    await scenePreview.start();
    const previousModel = scenePreview.state.model;
    const preview = volume as unknown as {
        _controller: NeuralProbeController | null;
        scheduleEditorTrainingCheck(): void;
        checkEditorTrainingInputs(): void;
    };
    preview._controller = scenePreview;
    Object.defineProperty(volume, 'enabledInHierarchy', { value: true });
    volume.editorPreview = 1;
    volume.sourceRoot = volume.node;
    jest.spyOn(preview, 'scheduleEditorTrainingCheck').mockImplementation(() => {});
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    const refresh = jest.spyOn(scenePreview, 'refreshEditorTraining');
    const workers = mockTrainingWorkers();
    const flags = jest.requireMock('internal:constants');
    const { EDITOR_NOT_IN_PREVIEW, NODEJS } = flags;
    try {
        Object.assign(flags, { EDITOR_NOT_IN_PREVIEW: true, NODEJS: false });
        preview.checkEditorTrainingInputs();
        expect(refresh).not.toHaveBeenCalled();
        volume.editorAutoRetrain = true;
        preview.checkEditorTrainingInputs();
        clock.mockReturnValue(749);
        preview.checkEditorTrainingInputs();
        expect(refresh).not.toHaveBeenCalled();

        const next = workers.next();
        clock.mockReturnValue(750);
        preview.checkEditorTrainingInputs();
        expect(refresh).toHaveBeenCalledTimes(1);
        const attempt = refresh.mock.results[0].value;
        const worker = await Promise.race([next, attempt.then(() => { throw Error(scenePreview.state.error); })]);
        expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'train-volume', options: expect.objectContaining({ ...volume.getTrainingRecipes().omni, lightKind: 'omni', captureSamples: true }),
        }), expect.any(Array));
        expect(scenePreview.state.trainingRuns).toBe(1);
        expect(scenePreview.state.model).toBe(previousModel);
        worker.fail('Test worker failure');
        await attempt;

        clock.mockReturnValue(1500);
        preview.checkEditorTrainingInputs();
        clock.mockReturnValue(2250);
        preview.checkEditorTrainingInputs();
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(capture).toHaveBeenCalledTimes(1);
        expect(scenePreview.state.phase).toBe('ready');
        expect(scenePreview.state.error).toBe('Test worker failure');
        expect(scenePreview.state.model).toBe(previousModel);
        expect(scenePreview.state.modelSource).toBe('asset');
        expect(volume.modelAsset).toBe(asset);
        expect(asset.json).toBe(savedJSON);
        expect(apply).toHaveBeenCalledTimes(1);
        expect(clear).not.toHaveBeenCalled();
        expect(saveProbeModelsInCreator).not.toHaveBeenCalled();
    } finally {
        Object.assign(flags, { EDITOR_NOT_IN_PREVIEW, NODEJS });
        preview._controller = null;
        workers.restore();
    }
});

test.each([false, true])('Scene View checks the bound geometry when enabled after an edit (%s)', async (edited) => {
    const { volume, snapshot, light, capture, apply, clear } = await fixture();
    Object.defineProperty(light, 'enabledInHierarchy', { value: true });
    jest.spyOn(light, 'luminousFlux', 'get').mockReturnValue(100);
    const scenePreview = createNeuralProbeController(volume, jest.fn());
    controller = scenePreview;
    await scenePreview.start();
    const previous = scenePreview.state.model;
    if (edited) snapshot.positions[0] = 0.25;

    const preview = volume as unknown as {
        _controller: NeuralProbeController | null;
        getEditorTrainingRoot(): Node | null;
        scheduleEditorTrainingCheck(): void;
        checkEditorTrainingInputs(): void;
    };
    preview._controller = scenePreview;
    jest.spyOn(preview, 'getEditorTrainingRoot').mockImplementation(() => volume.editorAutoRetrain ? volume.node.scene : null);
    jest.spyOn(preview, 'scheduleEditorTrainingCheck').mockImplementation(() => {});
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    const refresh = jest.spyOn(scenePreview, 'refreshEditorTraining');
    const workers = mockTrainingWorkers();
    try {
        volume.editorAutoRetrain = true;
        preview.checkEditorTrainingInputs();
        clock.mockReturnValue(750);
        const next = workers.next();
        preview.checkEditorTrainingInputs();
        const attempt = refresh.mock.results[0].value;
        if (edited) {
            const worker = await Promise.race([next, attempt.then(() => { throw Error(scenePreview.state.error); })]);
            expect(scenePreview.state.model).toBe(previous);
            worker.fail('End test training');
        }
        await attempt;
        expect(capture).toHaveBeenCalledTimes(1);
        expect(scenePreview.state.trainingRuns).toBe(edited ? 1 : 0);
        expect(apply).toHaveBeenCalledTimes(1);
        expect(clear).not.toHaveBeenCalled();
    } finally {
        preview._controller = null;
        workers.restore();
    }
});

test('Scene View debounces probe bounds and count across edits and rejects a newer unsampled configuration', async () => {
    const { volume, clear, apply } = await fixture();
    const scenePreview = createNeuralProbeController(volume, jest.fn());
    controller = scenePreview;
    await scenePreview.start();
    const previousModel = scenePreview.state.model;
    const preview = volume as unknown as {
        _controller: NeuralProbeController | null;
        getEditorTrainingRoot(): Node | null;
        scheduleEditorTrainingCheck(): void;
        checkEditorTrainingInputs(): void;
    };
    preview._controller = scenePreview;
    jest.spyOn(preview, 'getEditorTrainingRoot').mockReturnValue(volume.node.scene);
    jest.spyOn(preview, 'scheduleEditorTrainingCheck').mockImplementation(() => {});
    const clock = jest.spyOn(performance, 'now').mockReturnValue(-1000);
    const refresh = jest.spyOn(scenePreview, 'refreshEditorTraining').mockResolvedValue();
    preview.checkEditorTrainingInputs();
    clock.mockReturnValue(-250);
    preview.checkEditorTrainingInputs();
    expect(refresh).toHaveBeenCalledTimes(1);
    refresh.mockClear();

    volume.node.setScale(2, 1, 1);
    volume.minLightPosition.x = -20;
    clock.mockReturnValue(100);
    preview.checkEditorTrainingInputs();
    clock.mockReturnValue(1000);
    preview.checkEditorTrainingInputs();
    expect(refresh).not.toHaveBeenCalled();

    volume.maxPosition.x = 7;
    clock.mockReturnValue(1100);
    preview.checkEditorTrainingInputs();
    volume.probeCount = 12;
    clock.mockReturnValue(1600);
    preview.checkEditorTrainingInputs();
    clock.mockReturnValue(2349);
    preview.checkEditorTrainingInputs();
    expect(refresh).not.toHaveBeenCalled();
    clock.mockReturnValue(2350);
    preview.checkEditorTrainingInputs();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(scenePreview.state.model).toBe(previousModel);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled();

    const [current, confirmCurrent] = refresh.mock.calls[0];
    expect(current()).toBe(true);
    expect(confirmCurrent!()).toBe(true);
    volume.node.setPosition(4, 0, 0);
    expect(confirmCurrent!()).toBe(false);
    preview._controller = null;
});

test('Scene View watches both bound light and parent transforms and removes the listeners on stop', async () => {
    const { volume, state, lightNode } = await fixture();
    const parent = new Node('light rig');
    lightNode.parent!.addChild(parent);
    parent.addChild(lightNode);

    const preview = volume as unknown as {
        _controller: NeuralProbeController | null;
        watchEditorPreviewLights(): void;
        repaintSceneView(): void;
    };
    const repaint = jest.spyOn(preview, 'repaintSceneView').mockImplementation(() => {});
    preview._controller = state;
    preview.watchEditorPreviewLights();
    lightNode.setPosition(1, 0, 0);
    parent.setPosition(1, 0, 0);
    expect(repaint).toHaveBeenCalledTimes(2);

    preview._controller = null;
    preview.watchEditorPreviewLights();
    lightNode.setPosition(2, 0, 0);
    parent.setPosition(2, 0, 0);
    expect(repaint).toHaveBeenCalledTimes(2);
});

test('older scenes still warn on a stale model and do not enter the training cache', async () => {
    const { volume, state, snapshot, capture, clear, apply, read } = await fixture();
    expect(volume.autoRetrainOnEdit).toBe(false);
    snapshot.positions[0] = 0.25;
    await state.start();
    expect(state.state.phase).toBe('stale');
    expect(state.state.trainingRuns).toBe(0);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(saveProbeModelsInCreator).not.toHaveBeenCalled();
});

test('only the final settled edit captures, clears a stale field and reuses a matching cached model', async () => {
    const { volume, state, snapshot, sourceKeyFor, makeModel, capture, clear, apply, read } = await fixture();
    volume.autoRetrainOnEdit = true;
    jest.useFakeTimers();
    const first = state.start();
    jest.advanceTimersByTime(500);
    snapshot.positions[0] = 0.25;
    const second = state.start();
    jest.advanceTimersByTime(500);
    snapshot.albedos[0] = 0.1;
    const lastKey = await sourceKeyFor(snapshot);
    read.mockResolvedValue(makeModel(lastKey));
    const last = state.start();
    await Promise.all([first, second]);
    expect(capture).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    await last;
    expect(capture).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(lastKey, volume.getProbePlacement(), 'omni');
    expect(clear).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(state.state.phase).toBe('ready');
    expect(state.state.modelSource).toBe('cache');
    expect(state.state.model?.sourceKey).toBe(lastKey);
    expect(state.state.trainingRuns).toBe(0);
    expect(saveProbeModelsInCreator).toHaveBeenCalledTimes(1);
});

test('a lamp switched off while inference is pending also clears the previous dynamic bounce', async () => {
    const { state, volume, apply, light, lightNode } = await fixture();
    Object.defineProperty(light, 'enabledInHierarchy', { get: () => light.enabled });
    jest.spyOn(light, 'luminousFlux', 'get').mockReturnValue(100);
    const set = jest.fn();
    apply.mockReturnValue({ setRuntimeCoefficients: set } as unknown as LightProbesData);
    const bounce = dynamicBounce.createDynamicProbeBounce([[0, 0, 0]]);
    jest.spyOn(dynamicBounce, 'createDynamicProbeBounce').mockReturnValue(bounce);
    jest.spyOn(bounce, 'update').mockImplementation(() => {
        bounce.stats.activeProbes = light.enabled ? 1 : 0;
        bounce.coefficients[0] = light.enabled ? 3 : 0;
        return [0];
    });
    volume.dynamicIndirectLighting = true;
    await state.start();
    expect(state.state.phase).toBe('ready');
    state.update();
    expect(set.mock.lastCall![0][0]).toBe(3);
    set.mockClear();
    lightNode.setPosition(0.1, 0, 0);
    state.update();
    light.enabled = false;
    await new Promise((resolve) => setTimeout(resolve, 0));
    // No additional controller tick is needed to discard the stale reflected contribution.
    expect(set).toHaveBeenLastCalledWith(null);
    expect(bounce.stats.activeProbes).toBe(0);
});

test('a late geometry first bounce skips queued spotlight poses, then restores full quality after settling', async () => {
    const { state, volume, apply, lightNode, makeModel, snapshot } = await fixture();
    const spot = lightNode.addComponent(SpotLight);
    volume.lights = [spot];
    Object.defineProperty(spot, 'enabledInHierarchy', { value: true });
    jest.spyOn(spot, 'luminousFlux', 'get').mockReturnValue(100);
    const key = (await cache.sceneModelKeys(snapshot, volume.getProbePlacement(), ['spot'])).get('spot')!;
    const output = volume.probeCount * 27;
    volume.modelAsset!.json = serializeProbeModels([{
        ...makeModel(key),
        format: neuralProbeSpotModelFormat, lightKind: 'spot', layers: [8, 48, 48, output],
        weights: new Float32Array(48 * 9 + (48 + output) * 49), inputCenter: Array(8).fill(0), inputScale: Array(8).fill(1),
        validation: [{ position: [0, 0, 0, 0, 0, -1, 0.8, 0.3], expected: new Float32Array(output) }],
    }]);
    volume.geometryGuidedIndirect = true;
    volume.surfaceLightingQuality = NeuralProbeSurfaceQuality.High;
    apply.mockReturnValue({
        setRuntimeCoefficients: jest.fn(), setRuntimeMovableVisibility: jest.fn(), setRuntimeLocalReceivers: jest.fn(),
        setRuntimePlanarReceivers: jest.fn(), setRuntimeCoarsePlaneReceivers: jest.fn(),
    } as unknown as LightProbesData);
    const workers = mockTrainingWorkers();
    const bridge = jest.requireMock('../../cocos/gi/light-probe/runtime/probe-worker');
    bridge.usesPackagedGeometryWorker = true;
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
    try {
        const created = workers.next();
        const startup = state.start();
        const worker = await Promise.race([created, startup.then(() => { throw Error(state.state.error); })]);
        const last = () => worker.postMessage.mock.lastCall![0];
        const move = (x: number): void => { lightNode.setPosition(x, 0, 0); state.update(); };
        const reply = (id: number, first = false): void => worker.onmessage?.({ data: {
            id, type: first ? 'geometry-guide-first-bounce' : 'geometry-guide-result',
            values: [new Float32Array(output).fill(0.5).buffer],
        } });
        worker.onmessage?.({ data: {
            type: 'geometry-guide-ready', id: last().id, deferredBounces: true, statistics: { probeCount: 8 },
            visibility: { depths: new Uint16Array(8).fill(0xffff).buffer, resolution: 1, maxDistance: 30 },
        } });
        await flush();
        reply(last().id);
        await startup;
        move(0.1);
        await flush();
        const first = last();
        expect(first.previewSpotRays).toBeUndefined();
        move(0.2);
        move(0.3);
        expect(last()).toBe(first);
        reply(first.id, true);
        await flush();
        // No third update is necessary to fill the free Worker slot.
        const replacement = last();
        expect(replacement).toMatchObject({ type: 'geometry-guide-evaluate', previewSpotRays: 48, progressive: true });
        expect(replacement.poses[0].input[0]).toBe(0.3);
        expect(replacement.poses[0]).not.toHaveProperty('prediction');
        expect(replacement.poses[0]).not.toHaveProperty('confidence');
        expect(createProbeInference).not.toHaveBeenCalled();
        const calls = worker.postMessage.mock.calls;
        expect(calls[calls.length - 2][0]).toMatchObject({ id: first.id, resume: false, interrupt: true });
        reply(replacement.id, true);
        director.emit(Director.EVENT_AFTER_DRAW);
        await flush();
        expect(last()).toMatchObject({ id: replacement.id, resume: true });
        reply(replacement.id);
        await flush();
        move(0.4);
        await flush();
        expect(last().poses[0].input[0]).toBe(0.4);
        expect(last().previewSpotRays).toBeUndefined();
    } finally {
        bridge.usesPackagedGeometryWorker = false;
        workers.restore();
    }
});

// Match createRuntimeProbeData: the initial coefficients are applied before field registration.
function installMockField (data: LightProbesData): NeuralProbeVolume['applyPositions'] {
    return (_positions, initial) => {
        if (initial !== undefined) data.setRuntimeCoefficients(initial);
        return data;
    };
}

test.each([true, false])('packaged geometry uses the saved layout without model inference (deferred=%s)', async (supported) => {
    const { state, volume, apply, light, lightNode } = await fixture();
    Object.defineProperty(light, 'enabledInHierarchy', { value: true });
    jest.spyOn(light, 'luminousFlux', 'get').mockReturnValue(100);
    volume.geometryGuidedIndirect = true;
    const values: number[] = [];
    apply.mockImplementation(installMockField({
        setRuntimeCoefficients: (sh: Float32Array | null): void => { values.push(sh?.[0] ?? 0); },
        setRuntimeMovableVisibility: jest.fn(), setRuntimeLocalReceivers: jest.fn(),
        setRuntimePlanarReceivers: jest.fn(), setRuntimeCoarsePlaneReceivers: jest.fn(),
    } as unknown as LightProbesData));
    const workers = mockTrainingWorkers();
    const bridge = jest.requireMock('../../cocos/gi/light-probe/runtime/probe-worker');
    bridge.usesPackagedGeometryWorker = true;
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
    try {
        const created = workers.next();
        const startup = state.start();
        const worker = await Promise.race([created, startup.then(() => { throw Error(state.state.error); })]);
        const [init] = worker.postMessage.mock.calls[0];
        expect(init.type).toBe('geometry-guide-init');
        const reply = (id: number, scalar: number, first = false): void => worker.onmessage?.({
            data: {
                id, type: first ? 'geometry-guide-first-bounce' : 'geometry-guide-result',
                values: [new Float32Array(8 * 27).fill(scalar).buffer],
            },
        });
        worker.onmessage?.({ data: {
            type: 'geometry-guide-ready', id: init.id, deferredBounces: supported, statistics: { probeCount: 8 },
            visibility: { depths: new Uint16Array(8).fill(0xffff).buffer, resolution: 1, maxDistance: 30 },
        } });
        await flush();
        const last = () => worker.postMessage.mock.lastCall![0];
        expect(last()).toMatchObject({ type: 'geometry-guide-evaluate', packaged: true });
        expect(last().progressive).toBeUndefined();
        expect(init.positions).toEqual(volume.modelAsset!.json.models[0].placement.positions);
        expect(last().poses[0]).not.toHaveProperty('confidence');
        expect(last().poses[0]).not.toHaveProperty('prediction');
        reply(last().id, 1);
        await startup;
        expect(state.state.phase).toBe('ready');
        expect(state.state.geometryGuidance?.status).toBe('ready');
        expect(state.state.geometryOnlyKinds).toEqual(['omni']);
        expect(state.state.inference?.backend).toBe('worker');
        expect(createProbeInference).not.toHaveBeenCalled();
        const base = values[0];
        expect(base).toBeGreaterThan(0);

        const localLights = jest.spyOn(ProbeLocalReceivers.prototype, 'setLights');
        for (let frame = 0; frame < 10; ++frame) state.update();
        expect(localLights).not.toHaveBeenCalled();
        lightNode.setPosition(0.1, 0, 0);
        state.update();
        expect(localLights).toHaveBeenCalledTimes(3);
        await flush();
        const moved = last();
        expect(moved.poses[0]).not.toHaveProperty('prediction');
        expect(moved.poses[0]).not.toHaveProperty('confidence');
        expect(createProbeInference).not.toHaveBeenCalled();
        if (!supported) {
            expect(moved.progressive).toBeUndefined();
            reply(moved.id, 0.6);
            await flush();
            expect(values[values.length - 1]).toBeCloseTo(base * 0.6);
            return;
        }
        expect(moved).toMatchObject({ progressive: true, deferRefinement: true });
        reply(moved.id, 0.25, true);
        expect(state.state.firstBouncePublications).toBe(1);
        expect(state.state.inference?.position).toEqual([0.1, 0, 0]);
        expect(state.state.inference?.milliseconds).toBe(state.state.firstBounceMs);
        expect(values[values.length - 1]).toBeCloseTo(base * 0.25);
        director.emit(Director.EVENT_AFTER_DRAW);
        await flush();
        expect(last()).toMatchObject({ id: moved.id, resume: true });
        lightNode.setPosition(0.2, 0, 0);
        // Without inference, the replacement request follows the interrupt synchronously.
        const firstNewCall = worker.postMessage.mock.calls.length;
        state.update();
        expect(worker.postMessage.mock.calls[firstNewCall][0]).toMatchObject({
            id: moved.id, resume: false, interrupt: true, packaged: true,
        });
        await flush();
        const latest = last();
        expect(latest.poses[0].input).toEqual([0.2, 0, 0]);
        reply(moved.id, 999);
        await flush();
        expect(values[values.length - 1]).toBeCloseTo(base * 0.25);
        reply(latest.id, 0.4, true);
        director.emit(Director.EVENT_AFTER_DRAW);
        await flush();
        reply(latest.id, 0.8);
        await flush();
        const requests = worker.postMessage.mock.calls.length;
        expect(values[values.length - 1]).toBeGreaterThan(base * 0.4);
        expect(values[values.length - 1]).toBeLessThan(base * 0.8);
        for (let i = 0; i < 4; ++i) state.update();
        expect(values[values.length - 1]).toBeCloseTo(base * 0.8);
        state.update();
        await flush();
        expect(worker.postMessage).toHaveBeenCalledTimes(requests);

        localLights.mockClear();
        volume.indirectIntensity *= 2;
        state.update();
        expect(localLights).toHaveBeenCalledTimes(3);
        const tint = localLights.mock.calls[0][0][0].tint;
        volume.indirectIntensity = 0;
        state.update();
        expect(localLights).toHaveBeenLastCalledWith([]);
        expect(values[values.length - 1]).toBe(0);
        volume.indirectIntensity = 1;
        state.update();
        expect(localLights).toHaveBeenCalledTimes(9);
        expect(localLights.mock.calls[8][0][0].tint[0] * 2).toBeCloseTo(tint[0]);

        // Switching to the model keeps the trained weights and creates no second training job.
        const bound = state.state.models;
        volume.geometryGuidedIndirect = false;
        state.update();
        await flush();
        expect(state.state.phase).toBe('ready');
        expect(state.state.geometryGuidance).toBeUndefined();
        expect(state.state.geometryOnlyKinds).toBeUndefined();
        expect(createProbeInference).toHaveBeenCalledTimes(1);
        expect(state.state.inference?.backend).toBe('cpu');
        expect(state.state.models).toBe(bound);
        expect(state.state.modelSource).toBe('asset');
        expect(worker.terminate).toHaveBeenCalled();
    } finally {
        bridge.usesPackagedGeometryWorker = false;
        workers.restore();
    }
});

test.each(['prepare', 'initial', 'motion', 'both'])('geometry fallback respects model bounds and activation errors (%s)', async (phase) => {
    const { state, volume, apply, light, lightNode } = await fixture();
    const stationary = new Node('stationary').addComponent(SphereLight);
    const outside = new Node('outside').addComponent(SphereLight);
    for (const lamp of [stationary, outside]) {
        lightNode.scene!.addChild(lamp.node);
        Object.defineProperty(lamp.node, 'scene', { value: lightNode.scene });
    }
    stationary.node.setPosition(-1, 0, 0);
    outside.node.setPosition(6, 0, 0);
    volume.lights = [light, stationary, outside];
    for (const lamp of [light, stationary, outside]) {
        Object.defineProperty(lamp, 'enabledInHierarchy', { value: true });
        jest.spyOn(lamp, 'luminousFlux', 'get').mockReturnValue(100);
    }
    volume.geometryGuidedIndirect = true;
    const data = {
        setRuntimeCoefficients: jest.fn(), setRuntimeMovableVisibility: jest.fn(), setRuntimeLocalReceivers: jest.fn(),
        setRuntimePlanarReceivers: jest.fn(), setRuntimeCoarsePlaneReceivers: jest.fn(),
    };
    apply.mockImplementation(installMockField(data as unknown as LightProbesData));
    const workers = mockTrainingWorkers();
    const warnings = captureWarns();
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
    try {
        const created = workers.next();
        const startup = state.start();
        const worker = await Promise.race([created, startup.then(() => { throw Error(state.state.error); })]);
        const last = () => worker.postMessage.mock.lastCall![0];
        const fail = (): void => worker.onmessage?.({ data: {
            type: 'geometry-guide-error', id: last().id, message: 'geometry unavailable',
        } });
        if (phase === 'prepare') fail();
        else {
            worker.onmessage?.({ data: {
                type: 'geometry-guide-ready', id: last().id, statistics: { probeCount: 8 },
                visibility: { depths: new Uint16Array(8).fill(0xffff), resolution: 1, maxDistance: 30 },
            } });
            await flush();
            expect(last().poses).toHaveLength(3);
            expect(createProbeInference).not.toHaveBeenCalled();
            if (phase === 'both') {
                jest.mocked(createProbeInference).mockImplementationOnce(() => { throw new Error('model unavailable'); });
                fail();
                await startup;
                expect(state.state).toMatchObject({ phase: 'error', error: 'model unavailable' });
                expect(apply).not.toHaveBeenCalled();
                return;
            }
            if (phase === 'initial') fail();
            else {
                worker.onmessage?.({ data: {
                    type: 'geometry-guide-result', id: last().id, values: last().poses.map(() => new Float32Array(8 * 27).fill(1)),
                } });
                await startup;
                expect(data.setRuntimeCoefficients.mock.lastCall![0][0]).toBeGreaterThan(0);
                lightNode.setPosition(0.1, 0, 0);
                state.update();
                expect(last().poses).toHaveLength(1);
                fail();
                await flush();
                expect(data.setRuntimeLocalReceivers).toHaveBeenLastCalledWith(null);
                expect(data.setRuntimePlanarReceivers).toHaveBeenLastCalledWith(null);
                expect(data.setRuntimeCoarsePlaneReceivers).toHaveBeenLastCalledWith(null);
            }
        }
        await startup;
        expect(state.state.phase).toBe('ready');
        expect(state.state.geometryGuidance).toMatchObject({ status: 'fallback', reason: expect.stringContaining('geometry unavailable') });
        expect(state.state.geometryOnlyKinds).toBeUndefined();
        expect(state.state.inference?.backend).toBe('cpu');
        expect(state.getContributingLights().map((source) => source.node.name)).toEqual(['light', 'stationary']);
        expect(data.setRuntimeCoefficients.mock.lastCall![0]).toEqual(new Float32Array(8 * 27));
        expect(createProbeInference).toHaveBeenCalledTimes(1);
        const evaluator = jest.mocked(createProbeInference).mock.results[0].value;
        expect(evaluator.run.mock.calls[0][0]).toEqual([[phase === 'motion' ? 0.1 : 0, 0, 0], [-1, 0, 0]]);
        for (let frame = 0; frame < 3; ++frame) state.update();
        expect(evaluator.run).toHaveBeenCalledTimes(1);
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(warnings.captured.flat().join(' ')).toContain('geometry unavailable');
    } finally {
        warnings.stop();
        workers.restore();
    }
});

test('camera and lamp movement keep the saved model without starting a replacement job', async () => {
    const { volume, state, capture, clear, apply, read, lightNode, cameraNode } = await fixture();
    volume.autoRetrainOnEdit = true;
    lightNode.setPosition(0.5, 0.2, 0);
    cameraNode.setPosition(3, 4, 5);
    await state.start();
    expect(state.state.phase).toBe('ready');
    expect(state.state.modelSource).toBe('asset');
    expect(capture).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(saveProbeModelsInCreator).not.toHaveBeenCalled();

    lightNode.setPosition(0.3, 0, 0);
    cameraNode.setPosition(4, 4, 5);
    state.update();
    expect(capture).toHaveBeenCalledTimes(1);
});

test('a disabled volume cancels a scheduled automatic job before collecting scene data', async () => {
    const { volume, state, capture, read, apply } = await fixture();
    volume.autoRetrainOnEdit = true;
    jest.useFakeTimers();
    const pending = state.start();
    state.dispose();
    jest.advanceTimersByTime(1000);
    await pending;
    expect(capture).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
});

test('a published build never enters the automatic preview training path', async () => {
    const { volume, state, snapshot, capture, clear, apply, read } = await fixture();
    const flags = jest.requireMock('internal:constants');
    flags.PREVIEW = false;
    try {
        volume.autoRetrainOnEdit = true;
        snapshot.positions[0] = 0.25;
        await state.start();
        expect(state.state.phase).toBe('ready');
        expect(state.state.modelSource).toBe('asset');
        expect(capture).not.toHaveBeenCalled();
        expect(clear).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(apply).toHaveBeenCalledTimes(1);
        expect(saveProbeModelsInCreator).not.toHaveBeenCalled();
    } finally {
        flags.PREVIEW = true;
    }
});
