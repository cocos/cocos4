import { ENABLE_PROBE_TRAINER, USE_RUNTIME_PROBES } from 'internal:constants';
import { SphereLight } from '../../cocos/3d/lights/sphere-light-component';
import { BufferAsset } from '../../cocos/asset/assets/buffer-asset';
import JsonAsset from '../../cocos/asset/assets/json-asset';
import type { LightProbesData } from '../../cocos/gi/light-probe/light-probe';
import { NeuralProbeVolume } from '../../cocos/gi/light-probe/neural-probe-volume';
import { isProbeModel, trainingCacheKey } from '../../cocos/gi/light-probe/neural/cache';
import { createNeuralProbeController } from '../../cocos/gi/light-probe/neural/controller';
import { createCPUProbeInference } from '../../cocos/gi/light-probe/neural/cpu-inference';
import { ProbeGeometryGuideClient } from '../../cocos/gi/light-probe/solvers/geometry-guide-client';
import { createProbeInference } from '../../cocos/gi/light-probe/neural/inference';
import { localStride, localTransportFormat, predictLocalTransport } from '../../cocos/gi/light-probe/neural/local-transport';
import { decodeProbeBinary, encodeProbeBinary } from '../../cocos/gi/light-probe/neural/model-binary';
import {
    binaryProbeJSON, deserializeProbeModels, readSavedProbeLayout, readTrainingSourceKeys, serializeProbeModels, serializeProbeModelsBinary,
} from '../../cocos/gi/light-probe/neural/model-asset';
import { encodeProbeFloats } from '../../cocos/gi/light-probe/neural/model-float-storage';
import * as worker from '../../cocos/gi/light-probe/runtime/probe-worker';
import type { ProbeBounds, ProbeModel, ProbePoint } from '../../cocos/gi/light-probe/runtime/types';
import { Node, Scene } from '../../cocos/scene-graph';
import { validateModelStructure } from '../../editor/extensions/neural-probe-model/validation';
import { mockEnv } from '../utils/mock-cc-env';

const domain: ProbeBounds = { min: [-5, -5, -5], max: [5, 5, 5] };
const placement = { ...domain, count: 8 };

function localModel (lightKind: 'omni' | 'spot' = 'omni'): ProbeModel {
    const position = lightKind === 'spot' ? [0, 1, 0, 0, -1, 0, 0.9, 0.5] : [0, 1, 0];
    // Two upward-facing diffuse samples. One is unoccluded, the other is behind a blocker.
    const weights = new Float32Array(2 * localStride);
    for (let i = 0; i < 2; ++i) weights.set([i, 0, 0, 0, 0, 1, 0, 1, 0.5, 0.25, 0, -1, 0, 0.01, 0.001, 1], i * localStride);
    weights.fill(0xffffff, 16, localStride);
    const model: ProbeModel = {
        lightKind, format: localTransportFormat, activation: 'local-transport', output: 'incident-radiance-sh-rgb',
        weights, layers: [position.length, 2, localStride, 8 * 27], probeCount: 8, probeStride: 27,
        inputCenter: position.map(() => 0), inputScale: position.map(() => 1), lightDomain: domain,
        placement: {
            positions: [-1, 1].flatMap(x => [-1, 1].flatMap(y => [-1, 1].map(z => [x, y, z] as ProbePoint))),
            placementMs: 0, stats: { candidates: 8, pilotCount: 1, validation: 1, learnedError: 0, baselineError: 0 },
        },
        training: { samples: 1, heldout: 1, epochs: 1, patchCount: 2 },
        geometry: { triangles: 2, patches: 2 },
        metrics: { heldoutRelativeL2: 0, heldoutDiffuseRelativeL2: 0 },
        timings: { proxyMs: 0, transportMs: 0, teacherMs: 0, fitMs: 0, totalMs: 0 },
        validation: [],
    };
    model.validation.push({ position, expected: predictLocalTransport(model, position) });
    return model;
}

test('local transport survives editor validation, JSON round-trip and both runtime inference factories', async () => {
    const asset = JSON.parse(JSON.stringify(serializeProbeModels([localModel(), localModel('spot')])));
    expect(validateModelStructure(asset)).toBe(true);
    const models = deserializeProbeModels(asset, placement, domain);
    expect(models.size).toBe(2);
    for (const model of models.values()) {
        const [{ position, expected }] = model.validation;
        const engine = createProbeInference(model);
        const editor = createCPUProbeInference(model);
        expect(engine.backend).toBe('cpu');
        const verify = jest.fn();
        const [visible, shortRange] = await engine.run([position, position], verify, [Infinity, 0.5]);
        expect(engine.runSync?.([position, position], [Infinity, 0.5])).toEqual([visible, shortRange]);
        expect(verify).toHaveBeenCalledWith([visible, shortRange]);
        expect(visible).toEqual(expected);
        expect(visible[0]).toBeGreaterThan(0);
        expect(visible[27]).toBe(0);
        expect(shortRange.every((x) => x === 0)).toBe(true);
        expect(await editor.run([position])).toEqual([visible]);
        if (model.lightKind === 'spot') {
            const [away] = await engine.run([[0, 1, 0, 0, 1, 0, 0.9, 0.5]]);
            expect(away[0]).toBe(0);
        }
        editor.destroy();
        engine.destroy();
    }
});

test('rejects invalid local records and incompatible dimensions before activation', () => {
    const local = localModel();
    const read = (model: ProbeModel) => deserializeProbeModels(serializeProbeModels([model]), placement, domain);
    for (const invalid of [
        { ...local, lightKind: 'directional' as const }, { ...local, activation: 'tanh' },
        { ...local, weights: local.weights.slice(1) }, { ...local, layers: [3, 1, localStride * 2, 216] as ProbeModel['layers'] },
    ]) {
        expect(validateModelStructure(serializeProbeModels([invalid]))).toBe(false);
        expect(() => read(invalid)).toThrow();
    }
    for (const [index, value] of [[0, 8], [5, 0], [8, -1], [14, 0], [16, 0x1000000]]) {
        const invalid = localModel();
        invalid.weights[index] = value;
        expect(isProbeModel(invalid, placement, 'omni')).toBe(false);
        expect(() => read(invalid)).toThrow();
    }
    expect(trainingCacheKey('scene', true)).not.toBe(trainingCacheKey('scene', false));
});

test.each([false, true])('shared transport preserves independent gains and can be saved again (spot first=%s)', (spotFirst) => {
    const base = localModel(spotFirst ? 'spot' : 'omni');
    const other = localModel(spotFirst ? 'omni' : 'spot');
    other.weights[15] = Math.fround(0.7);
    other.weights[15 + localStride] = Math.fround(1.33);
    const asset = serializeProbeModels([base, other]);
    expect(asset.models[0].sharedTransportFrom).toBeUndefined();
    expect(asset.models[1].sharedTransportFrom).toBe(base.lightKind);
    expect(asset.models[1].weights.length).toBe(12); // Two Float32 gains in Base64.
    expect(validateModelStructure(asset)).toBe(true);
    const [a, b] = deserializeProbeModels(JSON.parse(JSON.stringify(asset)), placement, domain).values();
    expect(a.weights).toEqual(base.weights);
    expect(b.weights).toEqual(other.weights);
    expect(a.weights.buffer).not.toBe(b.weights.buffer);
    expect(serializeProbeModels([a, b])).toEqual(asset);
    b.weights[7] = 0.125;
    expect(a.weights[7]).toBe(1);
    const savedAlone = serializeProbeModels([b]);
    expect(savedAlone.models[0].sharedTransportFrom).toBeUndefined();
    expect(validateModelStructure(savedAlone)).toBe(true);
});

test('slightly different transport or probe layouts are saved in full', () => {
    const base = localModel();
    for (const [index, value] of [[1, -0], [8, 0.500001], [16, 0xfffffe]]) {
        const other = localModel('spot');
        other.weights[index] = value;
        const asset = serializeProbeModels([base, other]);
        expect(asset.models[1].sharedTransportFrom).toBeUndefined();
        const decoded = deserializeProbeModels(asset, placement, domain).get('spot')!;
        expect(decoded.weights).toEqual(other.weights);
    }
    const moved = localModel('spot');
    moved.placement.positions[0][0] += 0.2;
    expect(serializeProbeModels([base, moved]).models[1].sharedTransportFrom).toBeUndefined();
});

test('both loaders reject shared transport cycles, missing sources, mismatched sizes and invalid gains', () => {
    const asset = serializeProbeModels([localModel(), localModel('spot')]);
    const [base, gains] = asset.models;
    const invalid = (models: unknown[]): void => {
        const data = { format: asset.format, models };
        expect(validateModelStructure(data)).toBe(false);
        expect(() => deserializeProbeModels(data, placement, domain)).toThrow();
    };
    invalid([gains]);
    invalid([gains, base]);
    invalid([{ ...base, sharedTransportFrom: 'spot' }, gains]);
    invalid([base, { ...gains, sharedTransportFrom: 'spot' }]);
    invalid([base, { ...gains, weights: base.weights }]);
    invalid([base, { ...gains, layers: [8, 1, localStride, 216], weights: encodeProbeFloats(new Float32Array([1])) }]);
    for (const gain of [-1, 4.1, NaN, Infinity]) {
        invalid([base, { ...gains, weights: encodeProbeFloats(new Float32Array([1, gain])) }]);
    }
});

test.each([
    { guided: false, compact: false, native: false, training: false },
    { guided: true, compact: false, native: false, training: false },
    { guided: false, compact: true, native: false, training: false },
    { guided: true, compact: true, native: false, training: false },
    // Preserved TS can export NeuralProbeVolume without any of its feature flags.
    { guided: true, compact: false, native: true, training: false },
    { guided: true, compact: false, native: true, training: true },
])('bound model tracks range changes and respects solver availability %j', async ({ guided, compact, native, training }) => {
    const scene = new Scene('Volume');
    const emitter = new Node('Lamp');
    const field = new Node('Probes');
    for (const node of [emitter, field]) {
        scene.addChild(node);
        Object.defineProperty(node, 'scene', { value: scene });
    }
    const light = emitter.addComponent(SphereLight);
    Object.defineProperty(light, 'enabledInHierarchy', { value: true });
    jest.spyOn(light, 'luminousFlux', 'get').mockReturnValue(100);
    light.range = 10;
    emitter.setPosition(0, 4.99, 0);
    const volume = field.addComponent(NeuralProbeVolume);
    volume.probeCount = 8;
    volume.lights = [light];
    volume.verifyInference = true;
    volume.matchSceneExposure = false;
    volume.geometryGuidedIndirect = guided;
    volume.autoTrain = false;
    if (native && !training) {
        const file = new BufferAsset();
        file._nativeAsset = serializeProbeModelsBinary([localModel()]);
        volume.modelFile = file;
    } else {
        volume.modelAsset = new JsonAsset();
        volume.modelAsset.json = serializeProbeModels([localModel()]);
    }
    if (guided) {
        jest.spyOn(worker, 'supportsGeometryProbeWorker').mockReturnValue(!native);
        jest.spyOn(worker, 'openProbeWorker').mockReturnValue({
            onMessage: jest.fn(), onError: jest.fn(), terminate: jest.fn(), postMessage: jest.fn(),
        });
        jest.spyOn(volume, 'captureScene').mockResolvedValue({
            snapshot: { positions: new Float32Array(9), albedos: new Float32Array(3), twoSided: new Uint8Array(1), lightDomain: domain },
        } as Awaited<ReturnType<NeuralProbeVolume['captureScene']>>);
        jest.spyOn(ProbeGeometryGuideClient.prototype, 'prepare').mockResolvedValue({
            positions: localModel().placement.positions,
            statistics: { probeCount: 8, raysPerProbe: 1, maximumBounces: 1, pathVertices: 1 },
            visibility: { depths: new Uint16Array(8).fill(0xffff), resolution: 1, maxDistance: 30 },
        });
        // A surface at the origin receives light only within range. Its response
        // depends exclusively on the pose that crossed the Worker boundary.
        jest.spyOn(ProbeGeometryGuideClient.prototype, 'evaluate').mockImplementation(async (poses, width) => poses.map((pose) => {
            expect(pose).not.toHaveProperty('prediction');
            expect(pose).not.toHaveProperty('confidence');
            const distance = Math.hypot(...pose.input);
            return new Float32Array(width).fill(distance < pose.range! ? 1 / (distance * distance) : 0);
        }));
    }
    const values: number[] = [];
    const data = {
        setRuntimeCoefficients: (sh: Float32Array | null): void => { values.push(sh?.[0] ?? 0); },
        setRuntimeMovableVisibility: jest.fn(), setRuntimeLocalReceivers: jest.fn(),
        setRuntimePlanarReceivers: jest.fn(), setRuntimeCoarsePlaneReceivers: jest.fn(),
    } as unknown as LightProbesData;
    jest.spyOn(volume, 'applyPositions').mockImplementation((_positions, initial) => {
        if (initial !== undefined) data.setRuntimeCoefficients(initial);
        return data;
    });
    const recipes = jest.spyOn(volume, 'getTrainingRecipes');
    const flags = [mockEnv('PROBE_INFERENCE_ONLY', compact), mockEnv('JSB', native), mockEnv('ENABLE_PROBE_TRAINER', training)];
    if (native) flags.push(mockEnv('USE_RUNTIME_PROBES', training));
    const controller = createNeuralProbeController(volume);
    const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
    try {
        await controller.start();
        expect(ENABLE_PROBE_TRAINER).toBe(training);
        if (native) {
            expect(USE_RUNTIME_PROBES).toBe(training);
            expect(controller.state.inference?.backend).toBe('cpu');
            expect(volume.captureScene).not.toHaveBeenCalled();
            expect(worker.supportsGeometryProbeWorker).not.toHaveBeenCalled();
        }
        expect(controller.state.phase).toBe('ready');
        expect(controller.state.modelSource).toBe('asset');
        // Explicit requests must not discard a loaded asset or trigger an unsupported Worker.
        const loaded = controller.state.model;
        await controller.start(true);
        expect(await controller.refineLightPath(new Map([['omni', [[0, 0, 0]]]]))).toBe(false);
        expect(controller.state.model).toBe(loaded);
        expect(controller.state.phase).toBe('ready');
        expect(controller.state.trainingRuns).toBe(0);
        expect(recipes).not.toHaveBeenCalled();
        if (compact || native) {
            expect(volume.useGeometryGuide).toBe(false);
            expect(volume.geometryGuidedIndirect).toBe(guided);
            expect(controller.state.geometryGuidance).toBeUndefined();
            expect(await controller.refreshSurfaceCache()).toBe(false);
            await expect(volume.bakeSurfaceCache()).rejects.toThrow(/inference-only/);
            if (guided) expect(worker.openProbeWorker).not.toHaveBeenCalled();
        } else if (guided) expect(controller.state.geometryGuidance?.status).toBe('ready');
        expect(controller.state.verification?.maxError).toBe(0);
        expect(values[0]).toBeGreaterThan(0);
        emitter.setPosition(0, 5.01, 0);
        controller.update();
        // The current frame can draw the CPU result or start the guided Worker without waiting for a microtask.
        if (guided && !compact && !native) expect(ProbeGeometryGuideClient.prototype.evaluate).toHaveBeenCalledTimes(2);
        else expect(values).toHaveLength(2);
        await flush();
        expect(values[1] / values[0]).toBeGreaterThan(0.95);
        expect(values[1]).toBeLessThan(values[0]);
        light.range = 4;
        controller.update();
        await flush();
        expect(values[2]).toBe(0);
        for (let i = 0; i < 10; ++i) controller.update();
        await flush();
        expect(values.length).toBe(3);
        if (native) {
            expect(controller.state.phase).toBe('ready');
            expect(volume.applyPositions).toHaveBeenCalledTimes(1);
            expect(worker.openProbeWorker).not.toHaveBeenCalled();
        }
    } finally {
        controller.dispose();
        flags.forEach((flag) => flag.restore());
        jest.restoreAllMocks();
    }
});

test('saved transport requires matching bounce order and treats legacy models as three bounces', () => {
    const model = localModel();
    const older = serializeProbeModels([model]);
    expect(deserializeProbeModels(older, placement, domain, 3).size).toBe(1);
    expect(() => deserializeProbeModels(older, placement, domain, 1)).toThrow(/bounce count/);
    model.training.bounces = 4;
    const updated = serializeProbeModels([model]);
    expect(deserializeProbeModels(updated, placement, domain, 4).get('omni')!.training.bounces).toBe(4);
    expect(() => deserializeProbeModels(updated, placement, domain, 3)).toThrow(/bounce count/);
});

test('binary weights round-trip shared transport, distinct gains, signed zeros and the uncompressed fallback', () => {
    const models = [localModel(), localModel('spot')];
    for (const model of models) {
        const original = model.weights;
        const rows = 129;
        model.weights = new Float32Array(rows * localStride);
        model.layers[1] = rows;
        model.sourceKey = '1c'.repeat(32);
        for (let i = 0; i < rows; ++i) {
            const start = i * localStride;
            model.weights.set(original.subarray(0, localStride), start);
            model.weights[start + 1] = i / 1024;
            model.weights[start + 2] = i === 3 ? -0 : 0;
            model.weights[start + 3] = i === 55 ? 1e-40 : 0;
            if (model.lightKind === 'spot') model.weights[start + 15] = i % 3;
        }
        model.validation[0].expected = predictLocalTransport(model, model.validation[0].position);
    }
    const asset = serializeProbeModels(models);
    const owner = { sceneUuid: '走廊', componentUuid: 'volume' };
    const packed = serializeProbeModelsBinary(models, owner);
    const plain = encodeProbeBinary(asset, false);
    expect(packed.byteLength).toBeLessThan(plain.byteLength);
    expect(binaryProbeJSON(packed)).toEqual({ ...asset, owner });
    expect(readTrainingSourceKeys(packed)).toEqual(readTrainingSourceKeys(asset));
    expect(readSavedProbeLayout(packed, domain, domain)).toEqual(models[0].placement.positions);
    for (const binary of [packed, plain]) {
        const snapshot = binary.slice(0);
        const decoded = deserializeProbeModels(binary, placement, domain, 3);
        for (const model of models) {
            const restored = decoded.get(model.lightKind!)!;
            expect(new Uint32Array(restored.weights.buffer)).toEqual(new Uint32Array(model.weights.buffer));
            const fixture = restored.validation[0];
            expect(predictLocalTransport(restored, fixture.position)).toEqual(fixture.expected);
            restored.weights.fill(0);
        }
        expect(new Uint8Array(binary)).toEqual(new Uint8Array(snapshot));
        expect(() => deserializeProbeModels(binary, placement, domain, 1)).toThrow(/bounce/);
        expect(() => deserializeProbeModels(decodeProbeBinary(binary), placement, domain)).toThrow();
    }
});

test('rejects broken binary files, layout mismatches and invalid shared gains before activation', () => {
    const models = [localModel(), localModel('spot')];
    const binary = serializeProbeModelsBinary(models);
    const read = (file: ArrayBuffer) => deserializeProbeModels(file, placement, domain);
    for (const offset of [0, 4, 8, 24, binary.byteLength - 1]) {
        const copy = binary.slice(0);
        new Uint8Array(copy)[offset] ^= 1;
        expect(() => read(copy)).toThrow();
        expect(readTrainingSourceKeys(copy)).toBeNull();
    }
    for (const length of [0, 12, binary.byteLength - 4, binary.byteLength - 1]) {
        expect(() => read(binary.slice(0, length))).toThrow();
    }
    const invalid = localModel();
    invalid.weights[16] = 0x1000000;
    expect(() => read(serializeProbeModelsBinary([invalid]))).toThrow();
    models[1].weights[15] = 5;
    expect(() => read(serializeProbeModelsBinary(models))).toThrow();
    models[1].weights[15] = NaN;
    expect(() => serializeProbeModelsBinary(models)).toThrow();
});
