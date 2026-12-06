/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

import { JSB, MINIGAME, PREVIEW, RUNTIME_BASED } from 'internal:constants';
import { Light } from '../../../3d/lights/light-component';
import { Vec3, warn } from '../../../core';
import { createWorker } from '../../../misc/worker';
import type { IWorker } from '../../../misc/worker';
import type { NeuralProbeVolume } from '../neural-probe-volume';
import type { LightProbesData } from '../light-probe';
import { isProbeModel, readModel, sceneModelKeys, trainingOptions, writeModel } from './cache';
import { saveProbeModelsInCreator } from './creator-preview';
import type { ProbeModelEditorReference } from './creator-preview';
import { createProbeInference, probeInferenceBatchSize } from './inference';
import type { ProbeInference } from './inference';
import { isProbeLight, lightKind, sampleLight } from './light-sources';
import type { ProbeLight } from './light-sources';
import { deserializeProbeModels } from './model-asset';
import type { ProbeLightKind, ProbeModel, ProbePlacement, ProbePoint, ProbeSceneSnapshot } from './types';
import { neuralProbeWorkerSource } from './worker-source';

type ProbeModelSource = 'asset' | 'cache' | 'trained';

export interface NeuralProbeRuntimeState {
    phase: string;
    progress: number;
    trainingRuns: number;
    cacheHit: boolean;
    cacheReadMs: number;
    captureMs: number;
    keyMs: number;
    workerMs: number;
    activationMs: number;
    totalMs: number;
    captureDiagnostics?: unknown;
    model?: ProbeModel;
    models?: readonly ProbeModel[];
    modelSource?: ProbeModelSource;
    missingLightKinds?: readonly ProbeLightKind[];
    editorAsset?: ProbeModelEditorReference;
    editorSaveError?: string;
    verification?: { values: number; maxError: number };
    inference?: { position: ProbePoint; kind: ProbeLightKind; lights: number; milliseconds: number; backend: ProbeInference['backend'] };
    error?: string;
    cacheNotice?: string;
}

export interface NeuralProbeController {
    readonly state: Readonly<NeuralProbeRuntimeState>;
    getContributingLights(): readonly Light[];
    start(force?: boolean): Promise<void>;
    update(): void;
    dispose(): void;
}

interface LightSample {
    current: ReturnType<typeof sampleLight>;
    predicted?: { input: number[]; radiance: Float32Array };
    epoch: number;
}

interface ActiveModel {
    model: ProbeModel;
    inference: ProbeInference;
    pending: boolean;
    failed: boolean;
}

interface LoadedProbeModels {
    ordered: ProbeModel[];
    cacheWrites: Map<ProbeModel, string>;
    source: ProbeModelSource;
}

interface ActiveField {
    data: LightProbesData | null;
    models: Map<ProbeLightKind, ActiveModel>;
    samples: Map<ProbeLight, LightSample>;
    coefficients: Float32Array;
    dirty: boolean;
}

type WorkerProbeModel = Omit<ProbeModel, 'weights' | 'validation'> & {
    weights: Float32Array | ArrayBuffer;
    validation: { position: number[]; expected: Float32Array | ArrayBuffer }[];
};

type TrainingMessage =
    | { type: 'progress'; phase: string; progress: number }
    | { type: 'result'; artifact: WorkerProbeModel }
    | { type: 'error'; message: string };

const packagedTrainingWorker = MINIGAME || RUNTIME_BASED;
let packagedWorkerTail = Promise.resolve();

function queuePackagedTraining (run: () => Promise<LoadedProbeModels | null>): Promise<LoadedProbeModels | null> {
    const training = packagedWorkerTail.then(run);
    packagedWorkerTail = training.then(() => undefined, () => undefined);
    return training;
}

function openTrainingWorker (path: string): IWorker {
    if (packagedTrainingWorker) return createWorker(path);
    const url = URL.createObjectURL(new Blob([neuralProbeWorkerSource], { type: 'text/javascript' }));
    let worker: Worker;
    try {
        worker = new Worker(url);
    } finally {
        URL.revokeObjectURL(url);
    }
    return {
        postMessage: (message, transfer = []): void => worker.postMessage(message, transfer),
        onMessage: (listener): void => { worker.onmessage = ({ data }): void => listener(data); },
        onError: (listener): void => { worker.onerror = listener; },
        terminate: (): void => worker.terminate(),
    };
}

const bandGains = [Math.PI, 2 * Math.PI / 3, 2 * Math.PI / 3, 2 * Math.PI / 3, Math.PI / 4,
    Math.PI / 4, Math.PI / 4, Math.PI / 4, Math.PI / 4];

function same (a: readonly number[], b: readonly number[]): boolean {
    return a.length === b.length && a.every((value, i) => value === b[i]);
}

function publish (field: ActiveField): void {
    if (!field.data || !field.dirty) return;
    field.dirty = false;
    const { coefficients } = field;
    coefficients.fill(0);
    let hasLight = false;
    for (const { current, predicted } of field.samples.values()) {
        if (!current || !predicted) continue;
        hasLight = true;
        for (let i = 0; i < coefficients.length; ++i) {
            coefficients[i] += predicted.radiance[i] * bandGains[Math.floor(i / 3) % 9] * current.tint[i % 3];
        }
    }
    field.data.setRuntimeCoefficients(hasLight ? coefficients : null);
}

function destroyModels (models: Map<ProbeLightKind, ActiveModel> | undefined): void {
    if (models) for (const item of models.values()) item.inference.destroy();
}

export function createNeuralProbeController (volume: NeuralProbeVolume): NeuralProbeController {
    let state: NeuralProbeRuntimeState = {
        phase: 'idle',
        progress: 0,
        trainingRuns: 0,
        cacheHit: false,
        cacheReadMs: 0,
        captureMs: 0,
        keyMs: 0,
        workerMs: 0,
        activationMs: 0,
        totalMs: 0,
    };
    let active: ActiveField | null = null;
    let discovered: Light[] = [];
    let requestedKinds = new Set<ProbeLightKind>();
    let preparing = false;
    let cancelTraining: (() => void) | null = null;
    let generation = 0;
    let disposed = false;

    const change = (patch: Partial<NeuralProbeRuntimeState>): void => { state = { ...state, ...patch }; };

    function sources (): ProbeLight[] {
        const configured = volume.lights.length ? volume.lights : volume.light ? [volume.light] : discovered;
        const scene = volume.node.scene;
        return Array.from(new Set(configured.filter(isProbeLight).filter((light) => light.isValid && light.node.scene === scene)));
    }

    function syncSamples (field: ActiveField, lights: ProbeLight[]): void {
        const remaining = new Set(field.samples.keys());
        for (const light of lights) {
            const item = field.models.get(lightKind(light));
            if (!item) continue;
            remaining.delete(light);
            const next = sampleLight(light, item.model.lightDomain, volume.indirectIntensity);
            const existing = field.samples.get(light);
            if (!existing) {
                if (next) field.samples.set(light, { current: next, epoch: 0 });
                continue;
            }
            if (!next) {
                if (existing.current) {
                    existing.current = null;
                    ++existing.epoch;
                    field.dirty = true;
                }
                continue;
            }
            if (!existing.current && existing.predicted && !same(existing.predicted.input, next.input)) {
                existing.predicted = undefined;
            }
            if (!existing.current || !same(existing.current.tint, next.tint)) field.dirty = true;
            existing.current = next;
        }
        for (const light of remaining) {
            field.samples.delete(light);
            field.dirty = true;
        }
    }

    async function infer (field: ActiveField, kind: ProbeLightKind, item: ActiveModel, current: () => boolean): Promise<void> {
        if (item.pending || item.failed) return;
        const batch: { light: ProbeLight; sample: LightSample; input: number[]; epoch: number }[] = [];
        for (const [light, sample] of field.samples) {
            const { current, predicted } = sample;
            if (current && lightKind(light) === kind && (!predicted || !same(predicted.input, current.input))) {
                batch.push({ light, sample, input: current.input, epoch: sample.epoch });
            }
        }
        if (!batch.length) return;
        item.pending = true;
        const started = performance.now();
        try {
            for (let i = 0; i < batch.length; i += probeInferenceBatchSize) {
                const group = batch.slice(i, i + probeInferenceBatchSize);
                // eslint-disable-next-line no-await-in-loop -- Reuse inference resources across batches.
                const values = await item.inference.run(group.map(({ input }) => input));
                if (!current()) return;
                // The lamp can be disabled or leave the domain while results are in flight.
                syncSamples(field, sources());
                for (const [index, { light, sample, input, epoch }] of group.entries()) {
                    if (field.samples.get(light) !== sample || !sample.current || sample.epoch !== epoch) continue;
                    if (!values[index].every(Number.isFinite)) throw new Error('Neural probe inference produced non-finite coefficients.');
                    sample.predicted = { input, radiance: values[index] };
                    field.dirty = true;
                }
                publish(field);
            }
            const [x, y, z] = batch[0].input;
            change({
                inference: {
                    position: [x, y, z],
                    kind,
                    lights: batch.length,
                    milliseconds: performance.now() - started,
                    backend: item.inference.backend,
                },
            });
        } catch (error) {
            if (current()) {
                if (!field.data) throw error;
                item.failed = true;
                for (const [light, sample] of field.samples) {
                    if (lightKind(light) === kind) sample.predicted = undefined;
                }
                field.dirty = true;
                publish(field);
                const allFailed = Array.from(field.models.values()).every((model) => model.failed);
                change({ error: String(error), phase: allFailed && !preparing ? 'error' : state.phase });
            }
        } finally {
            item.pending = false;
        }
    }

    function tick (field: ActiveField, lights: ProbeLight[], current = (): boolean => !disposed && active === field): Promise<void>[] {
        syncSamples(field, lights);
        publish(field);
        return Array.from(field.models, ([kind, item]) => infer(field, kind, item, current));
    }

    function train (snapshot: ProbeSceneSnapshot, placement: ProbePlacement, kind: ProbeLightKind): Promise<ProbeModel> {
        change({ phase: 'worker', progress: 0, trainingRuns: state.trainingRuns + 1 });
        const worker = openTrainingWorker(volume.workerScriptPath);
        return new Promise((resolve, reject) => {
            let closed = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const close = (): void => {
                closed = true;
                if (timer !== undefined) clearTimeout(timer);
                cancelTraining = null;
                try { worker.terminate(); } catch (error) { warn(error); }
            };
            const fail = (error: unknown): void => {
                if (closed) return;
                close();
                reject(error);
            };
            const trackProgress = (): void => {
                if (!packagedTrainingWorker) return;
                if (timer !== undefined) clearTimeout(timer);
                timer = setTimeout(() => fail(new Error('Neural probe training Worker stopped responding.')), 120_000);
            };
            cancelTraining = (): void => fail(new Error('Neural probe training cancelled.'));
            try {
                worker.onMessage((data: TrainingMessage): void => {
                    if (closed) return;
                    if (data?.type === 'progress') {
                        trackProgress();
                        change({ phase: data.phase, progress: data.progress });
                        return;
                    }
                    if (data?.type !== 'result') {
                        fail(new Error(data?.type === 'error' ? data.message : 'Invalid neural probe Worker reply.'));
                        return;
                    }
                    try {
                        const { artifact } = data;
                        const weights = artifact.weights instanceof Float32Array ? artifact.weights : new Float32Array(artifact.weights);
                        const validation = artifact.validation.map(({ position, expected }) => ({
                            position, expected: expected instanceof Float32Array ? expected : new Float32Array(expected),
                        }));
                        close();
                        resolve({ ...artifact, weights, validation });
                    } catch (error) {
                        fail(error);
                    }
                });
                worker.onError((error: unknown): void => {
                    const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
                        ? error.message : 'Neural probe Worker failed.';
                    fail(new Error(message));
                });
                trackProgress();
                const options = { ...trainingOptions[kind], lightKind: kind };
                const { positions, albedos, twoSided, lightDomain } = snapshot;
                const buffers = { positions: positions.buffer, albedos: albedos.buffer, twoSided: twoSided.buffer, lightDomain };
                const request = {
                    type: 'train-volume',
                    snapshot: packagedTrainingWorker ? buffers : snapshot,
                    placement,
                    options,
                    packaged: packagedTrainingWorker,
                };
                worker.postMessage(request, [buffers.positions, buffers.albedos, buffers.twoSided]);
            } catch (error) {
                fail(error);
            }
        });
    }

    async function loadModels (
        placement: ProbePlacement,
        kinds: ProbeLightKind[],
        force: boolean,
        current: () => boolean,
    ): Promise<LoadedProbeModels | null> {
        if (!force && volume.modelAsset) {
            change({ phase: 'asset' });
            const models = deserializeProbeModels(volume.modelAsset.json, placement, volume.getLightDomain());
            const missingLightKinds = kinds.filter((kind) => !models.has(kind));
            const ordered = kinds.filter((kind) => models.has(kind)).map((kind) => models.get(kind)!);
            change({ missingLightKinds });
            if (!ordered.length) {
                throw new Error(`The probe model asset has no model for the configured light kinds: ${missingLightKinds.join(', ')}.`);
            }
            return { ordered, cacheWrites: new Map(), source: 'asset' };
        }
        if (JSB) throw new Error('Native neural probes require a model trained in Creator.');

        change({ phase: 'capture' });
        const captureStarted = performance.now();
        const { snapshot, diagnostics } = await volume.captureScene();
        if (!current()) return null;
        change({ phase: 'cache', captureMs: performance.now() - captureStarted, captureDiagnostics: diagnostics });
        if (!diagnostics.sourceTriangles) {
            throw new Error('NeuralProbeVolume found no readable static triangles with supported opaque standard materials.');
        }
        let keys = new Map<ProbeLightKind, string>();
        const artifacts = new Map<ProbeLightKind, ProbeModel>();
        try {
            const keyStarted = performance.now();
            keys = await sceneModelKeys(snapshot, placement, kinds);
            if (!current()) return null;
            change({ keyMs: performance.now() - keyStarted });
            if (!force) {
                const readStarted = performance.now();
                const cached = await Promise.all(kinds.map((kind) => readModel(keys.get(kind)!, placement, kind)));
                if (!current()) return null;
                for (const [i, artifact] of cached.entries()) if (artifact) artifacts.set(kinds[i], artifact);
                change({ cacheHit: artifacts.size === kinds.length, cacheReadMs: performance.now() - readStarted });
            }
        } catch (error) {
            if (current()) change({ cacheNotice: String(error) });
        }
        if (!current()) return null;

        const missing = kinds.filter((kind) => !artifacts.has(kind));
        const cacheWrites = new Map<ProbeModel, string>();
        for (const [index, kind] of missing.entries()) {
            // Transfer the original scene buffers to the last worker that needs them.
            const input = index === missing.length - 1 ? snapshot : {
                ...snapshot, positions: snapshot.positions.slice(), albedos: snapshot.albedos.slice(), twoSided: snapshot.twoSided.slice(),
            };
            const workerStarted = performance.now();
            // eslint-disable-next-line no-await-in-loop -- Fit one model at a time to bound worker memory.
            const model = await train(input, placement, kind);
            if (!current()) return null;
            if (!isProbeModel(model, placement, kind)) throw new Error('Neural probe model has invalid dimensions or data.');
            artifacts.set(kind, model);
            const key = keys.get(kind);
            if (key) cacheWrites.set(model, key);
            change({ workerMs: state.workerMs + performance.now() - workerStarted });
        }
        return { ordered: kinds.map((kind) => artifacts.get(kind)!), cacheWrites, source: missing.length ? 'trained' : 'cache' };
    }

    async function prepare (id: number, kinds: ProbeLightKind[], force: boolean): Promise<void> {
        const started = performance.now();
        const current = (): boolean => !disposed && generation === id;
        const { min, max } = volume.getWorldBounds();
        const placement: ProbePlacement = {
            min: [min.x, min.y, min.z], max: [max.x, max.y, max.z], count: volume.probeCount,
        };
        change({
            progress: 0,
            cacheHit: false,
            cacheReadMs: 0,
            captureMs: 0,
            keyMs: 0,
            workerMs: 0,
            captureDiagnostics: undefined,
            error: undefined,
            inference: undefined,
            verification: undefined,
            cacheNotice: undefined,
            editorSaveError: undefined,
            editorAsset: undefined,
            missingLightKinds: undefined,
        });
        const needsWorkerSlot = packagedTrainingWorker && (force || !volume.modelAsset);
        if (needsWorkerSlot) change({ phase: 'worker-queue' });
        // Hold one slot across capture and training, so queued volumes retain no scene buffers.
        const load = (): Promise<LoadedProbeModels | null> => (current()
            ? loadModels(placement, kinds, force, current)
            : Promise.resolve(null));
        const loaded = await (needsWorkerSlot ? queuePackagedTraining(load) : load());
        if (!loaded || !current()) return;
        const { ordered, cacheWrites, source } = loaded;

        const models = new Map<ProbeLightKind, ActiveModel>();
        let installed = false;
        let initializing = true;
        const activationStarted = performance.now();
        change({ phase: 'activate', progress: 1 });
        try {
            const model = ordered[0];
            const positions = model.placement.positions;
            for (const artifact of ordered) {
                if (!artifact.placement.positions.every((point, index) => same(point, positions[index]))) {
                    throw new Error('Neural probe models must share the same probe positions.');
                }
                const inference = createProbeInference(artifact);
                models.set(artifact.lightKind ?? 'omni', { model: artifact, inference, pending: false, failed: false });
            }
            if (volume.verifyInference) {
                let maxError = 0;
                let values = 0;
                for (const item of models.values()) {
                    // eslint-disable-next-line no-await-in-loop -- Keep verification readbacks sequential.
                    const actual = await item.inference.run(item.model.validation.map(({ position }) => position));
                    if (!current()) return;
                    for (const [i, { expected }] of item.model.validation.entries()) {
                        for (let j = 0; j < expected.length; ++j) {
                            maxError = Math.max(maxError, Math.abs(actual[i][j] - expected[j]));
                            ++values;
                        }
                    }
                }
                if (!values || !(maxError < 1e-4)) throw new Error('Neural probe inference parity check failed.');
                change({ verification: { values, maxError } });
            }
            const next: ActiveField = {
                data: null, models, samples: new Map(), coefficients: new Float32Array(model.layers[3]), dirty: true,
            };
            // Keep the old field live while the replacement's first GPU results are pending.
            await Promise.all(tick(next, sources(), () => initializing && current()));
            if (!current()) return;
            syncSamples(next, sources());
            next.data = volume.applyPositions(positions.map((p) => new Vec3(p[0], p[1], p[2])));
            publish(next);
            destroyModels(active?.models);
            active = next;
            installed = true;
            for (const [artifact, key] of cacheWrites) {
                try {
                    // eslint-disable-next-line no-await-in-loop -- Persist one trained model at a time.
                    await writeModel(key, artifact);
                } catch (error) {
                    if (current()) change({ cacheNotice: String(error) });
                }
                if (!current()) return;
            }
            change({
                model,
                models: ordered,
                modelSource: source,
                phase: 'ready',
                activationMs: performance.now() - activationStarted,
                totalMs: performance.now() - started,
            });
            if (PREVIEW && source !== 'asset') {
                const sceneUuid = volume.node.scene?.uuid;
                if (!sceneUuid || !current()) return;
                try {
                    const target = { sceneUuid, nodeUuid: volume.node.uuid, componentUuid: volume.uuid };
                    const reference = await saveProbeModelsInCreator(target, ordered, current);
                    if (reference && current()) change({ editorAsset: reference });
                } catch (error) {
                    if (current()) change({ editorSaveError: String(error) });
                }
            }
        } finally {
            initializing = false;
            if (!installed) destroyModels(models);
        }
    }

    async function start (force = false): Promise<void> {
        if (disposed) return;
        const id = ++generation;
        cancelTraining?.();
        const scene = volume.node.scene;
        discovered = scene?.getComponentsInChildren(Light) ?? [];
        requestedKinds = new Set(sources().map(lightKind));
        if (!requestedKinds.size) {
            preparing = false;
            change({ phase: 'idle', error: undefined });
            return;
        }
        preparing = true;
        // Stable ordering keeps the primary model and panel diagnostics consistent.
        const kinds = (['omni', 'spot', 'directional'] as const).filter((kind) => requestedKinds.has(kind));
        try {
            await prepare(id, kinds, force);
        } catch (error) {
            if (!disposed && id === generation) {
                change({ phase: 'error', error: error instanceof Error ? error.message : String(error) });
            }
        } finally {
            if (id === generation) preparing = false;
        }
    }

    return {
        get state (): Readonly<NeuralProbeRuntimeState> { return state; },
        getContributingLights (): readonly Light[] {
            if (!active) return [];
            return Array.from(active.samples).filter(([, sample]) => sample.current && sample.predicted).map(([light]) => light);
        },
        start,
        update (): void {
            if (disposed) return;
            const lights = sources();
            if (active) tick(active, lights);
            if (!preparing && lights.some((light) => !requestedKinds.has(lightKind(light)) && !active?.models.has(lightKind(light)))) {
                start().catch(warn);
            }
        },
        dispose (): void {
            disposed = true;
            ++generation;
            cancelTraining?.();
            destroyModels(active?.models);
            active = null;
        },
    };
}
