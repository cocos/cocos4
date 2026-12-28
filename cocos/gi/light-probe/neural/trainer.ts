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

import { MINIGAME, RUNTIME_BASED } from 'internal:constants';
import { warn } from '../../../core';
import type { NeuralProbeVolume } from '../neural-probe-volume';
import type { NeuralSceneCapture } from '../neural-scene';
import { openProbeWorker } from '../runtime/probe-worker';
import type { LoadedProbeModels, NeuralProbeRuntimeState } from './controller';
import { localTransportFormat } from './local-transport';
import { getSceneViewSubtleCrypto } from './scene-view-model-asset';
import type { ProbeLightKind, ProbeLightTrainingPath, ProbeModel, ProbePlacement, ProbeSceneSnapshot, ProbeTrainingSampleCache } from './types';
import { isProbeModel, readModel, readTrainingSamples, sceneModelKeys, trainingCacheKey, writeModel, writeTrainingSamples } from './cache';
import type { ProbeTrainingOptions, ProbeTrainingRecipes } from './cache';

type WorkerProbeModel = Omit<ProbeModel, 'weights' | 'validation'> & {
    weights: Float32Array | ArrayBuffer;
    validation: { position: number[]; expected: Float32Array | ArrayBuffer }[];
};

type TrainingMessage =
    | { type: 'progress'; phase: string; progress: number }
    | { type: 'result'; artifact: WorkerProbeModel; sampleCache?: ProbeTrainingSampleCache }
    | { type: 'error'; message: string };

const packagedTrainingWorker = MINIGAME || RUNTIME_BASED;
let trainingTail: Promise<void> | undefined;

function queueTraining (run: () => Promise<LoadedProbeModels | null>): Promise<LoadedProbeModels | null> {
    const training = (trainingTail ?? Promise.resolve()).then(run);
    trainingTail = training.then(() => undefined, () => undefined);
    return training;
}

interface CapturedInputs { scene: NeuralSceneCapture; keys: Map<ProbeLightKind, string> }
type Current = () => boolean;

interface ProbeTrainer {
    cancel(): void;
    queueTraining: typeof queueTraining;
    measureCapture(current: Current): Promise<NeuralSceneCapture>;
    measureSourceKeys(
        snapshot: ProbeSceneSnapshot, placement: ProbePlacement, kinds: ProbeLightKind[], recipes: ProbeTrainingRecipes, current: Current,
    ): Promise<Map<ProbeLightKind, string>>;
    loadTrainedModels(
        placement: ProbePlacement, kinds: ProbeLightKind[], recipes: ProbeTrainingRecipes, force: boolean,
        current: Current, captured?: CapturedInputs, focus?: ProbeLightTrainingPath,
    ): Promise<LoadedProbeModels | null>;
    persist(cacheWrites: Map<ProbeModel, string>, current: Current): Promise<void>;
}

/** Training owns the Worker protocol, scene samples and IndexedDB writes. Inference only reads model assets. */
export function createProbeTrainer (
    volume: NeuralProbeVolume,
    scenePreview: boolean,
    change: (patch: Partial<NeuralProbeRuntimeState>) => void,
    getState: () => Readonly<NeuralProbeRuntimeState>,
    getModels: () => ReadonlyMap<ProbeLightKind, { model: ProbeModel }> | undefined,
): ProbeTrainer {
    let cancelTraining: (() => void) | null = null;

    function train (
        snapshot: ProbeSceneSnapshot,
        placement: ProbePlacement,
        kind: ProbeLightKind,
        recipe: ProbeTrainingOptions,
        options: {
            localTransport: boolean;
            sampleCache?: ProbeTrainingSampleCache;
            focusPoses?: readonly number[][];
            previous?: ProbeModel;
            fixedPlacement?: ProbeModel['placement'];
        },
    ): Promise<{ model: ProbeModel; sampleCache?: ProbeTrainingSampleCache }> {
        change({ phase: 'worker', progress: 0, trainingRuns: getState().trainingRuns + 1 });
        const worker = openProbeWorker(volume.workerScriptPath);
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
                if (!packagedTrainingWorker && !scenePreview) return;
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
                        resolve({ model: { ...artifact, weights, validation }, sampleCache: data.sampleCache });
                    } catch (error) {
                        fail(error);
                    }
                });
                worker.onError((error: unknown): void => {
                    const message = typeof error === 'object' && error && 'message' in error && (error as { message: unknown }).message;
                    fail(new Error(typeof message === 'string' ? message : 'Neural probe Worker failed.'));
                });
                trackProgress();
                const { sampleCache, focusPoses, previous, fixedPlacement, localTransport } = options;
                const base = { ...recipe, lightKind: kind, localTransport };
                const trainingOptions = packagedTrainingWorker ? base : {
                    ...base,
                    captureSamples: true,
                    sampleCache,
                    focusPoses,
                    previousWeights: previous?.weights,
                    previousSpotQuadrature: previous?.training.spotQuadrature ?? 0,
                    previousPlaneVisibility: previous?.training.planeVisibility ?? 0,
                    probePositions: fixedPlacement?.positions,
                    probePlacementStats: fixedPlacement?.stats,
                };
                const { positions, albedos, twoSided, lightDomain } = snapshot;
                const buffers = { positions: positions.buffer, albedos: albedos.buffer, twoSided: twoSided.buffer, lightDomain };
                const request = {
                    type: 'train-volume',
                    snapshot: packagedTrainingWorker ? buffers : snapshot,
                    placement,
                    options: trainingOptions,
                    packaged: packagedTrainingWorker,
                };
                worker.postMessage(request, [buffers.positions, buffers.albedos, buffers.twoSided]);
            } catch (error) {
                fail(error);
            }
        });
    }

    async function measureCapture (current: () => boolean): Promise<NeuralSceneCapture> {
        change({ phase: 'capture' });
        const started = performance.now();
        const scene = await volume.captureScene(() => !current());
        if (current()) change({ captureMs: performance.now() - started, captureDiagnostics: scene.diagnostics });
        return scene;
    }

    async function measureSourceKeys (
        snapshot: ProbeSceneSnapshot,
        placement: ProbePlacement,
        kinds: ProbeLightKind[],
        recipes: ProbeTrainingRecipes,
        current: () => boolean,
    ): Promise<Map<ProbeLightKind, string>> {
        const started = performance.now();
        const keys = await sceneModelKeys(snapshot, placement, kinds, scenePreview ? getSceneViewSubtleCrypto() : undefined, recipes);
        if (current()) change({ keyMs: performance.now() - started });
        return keys;
    }

    async function loadTrainedModels (
        placement: ProbePlacement,
        kinds: ProbeLightKind[],
        recipes: ProbeTrainingRecipes,
        force: boolean,
        current: () => boolean,
        captured?: CapturedInputs,
        focus?: ProbeLightTrainingPath,
    ): Promise<LoadedProbeModels | null> {
        const { snapshot, diagnostics } = captured?.scene ?? await measureCapture(current);
        if (!current()) return null;
        change({ phase: 'cache' });
        if (!diagnostics.sourceTriangles) {
            throw new Error('NeuralProbeVolume found no readable static triangles with supported opaque standard materials.');
        }
        let keys = captured?.keys ?? new Map<ProbeLightKind, string>();
        const artifacts = new Map<ProbeLightKind, ProbeModel>();
        try {
            if (!captured) keys = await measureSourceKeys(snapshot, placement, kinds, recipes, current);
            if (!current()) return null;
            if (!force && !scenePreview) {
                const readStarted = performance.now();
                const cached = await Promise.all(kinds.map((kind) => readModel(keys.get(kind)!, placement, kind)));
                if (!current()) return null;
                for (const [i, artifact] of cached.entries()) {
                    if (artifact && (artifact.training.bounces ?? 3) === (recipes[kinds[i]].maximumBounces ?? 3)) {
                        artifacts.set(kinds[i], artifact);
                    }
                }
                change({ cacheHit: artifacts.size === kinds.length, cacheReadMs: performance.now() - readStarted });
            }
        } catch (error) {
            if (current()) change({ cacheNotice: String(error) });
        }
        if (!current()) return null;

        const previous = focus && getModels();
        const currentModels = previous && kinds.every((kind) => keys.has(kind) && previous.get(kind)?.model.sourceKey === keys.get(kind))
            ? previous : undefined;
        if (focus && currentModels) {
            for (const kind of kinds) if (!focus.has(kind)) artifacts.set(kind, currentModels.get(kind)!.model);
        }
        let fixedPlacement = currentModels?.get(kinds[0])?.model.placement ?? artifacts.values().next().value?.placement;
        const refinement: NonNullable<NeuralProbeRuntimeState['refinement']> = [];
        const missing = kinds.filter((kind) => !artifacts.has(kind));
        const cacheWrites = new Map<ProbeModel, string>();
        let installedRefinement = false;
        for (const [index, kind] of missing.entries()) {
            // Transfer the original scene buffers to the last worker that needs them.
            const input = index === missing.length - 1 ? snapshot : {
                ...snapshot, positions: snapshot.positions.slice(), albedos: snapshot.albedos.slice(), twoSided: snapshot.twoSided.slice(),
            };
            const recipe = recipes[kind];
            const key = keys.get(kind);
            // Refinement reuses the active model's topology and teacher. A
            // full retrain is the explicit migration path for dense assets.
            const previousModel = currentModels?.get(kind)?.model;
            const localTransport = kind !== 'directional' && (!previousModel || previousModel.format === localTransportFormat);
            const sampleKey = key && trainingCacheKey(key, localTransport);
            let sampleCache: ProbeTrainingSampleCache | undefined;
            if (sampleKey && !packagedTrainingWorker) {
                const readStarted = performance.now();
                try {
                    // eslint-disable-next-line no-await-in-loop -- Keep at most one corpus in main-thread memory.
                    sampleCache = await readTrainingSamples(sampleKey);
                } catch (error) {
                    if (current()) change({ cacheNotice: String(error) });
                }
                if (!current()) return null;
                change({ cacheReadMs: getState().cacheReadMs + performance.now() - readStarted });
            }
            const workerStarted = performance.now();
            // eslint-disable-next-line no-await-in-loop -- Fit one model at a time to bound worker memory.
            const result = await train(input, placement, kind, recipe, {
                localTransport,
                sampleCache,
                focusPoses: focus?.get(kind),
                previous: previousModel,
                fixedPlacement,
            });
            if (!current()) return null;
            change({ workerMs: getState().workerMs + performance.now() - workerStarted });
            const trained = result.model;
            const model = { ...trained, training: { ...trained.training, sampleBudget: recipe.trainingCount } };
            if ((model.training.bounces ?? 3) !== (recipe.maximumBounces ?? 3)) throw new Error('Training Worker returned a different bounce count.');
            if (!isProbeModel(model, placement, kind)) throw new Error('Neural probe model has invalid dimensions or data.');
            fixedPlacement ??= model.placement;
            let accepted = true;
            if (focus?.has(kind)) {
                const {
                    newSamples = 0, reusedSamples = 0,
                    previousHeldoutDiffuseRelativeL2: previousError = null,
                    previousHeldoutDiffuseRmse: previousRmse = null,
                } = model.training;
                const candidateError = model.metrics.heldoutDiffuseRelativeL2;
                const candidateRmse = model.metrics.heldoutDiffuseRmse;
                // Compare both models on the same reference labels. Even an all-dark
                // held-out set can detect a regression through its absolute RMSE.
                if (previousModel) {
                    accepted = newSamples > 0 && previousRmse !== null
                        && candidateRmse !== undefined && candidateRmse <= previousRmse * 1.01 + 1e-8;
                }
                refinement.push({ kind, accepted, reusedSamples, newSamples, previousError, candidateError });
                installedRefinement ||= accepted;
            }
            artifacts.set(kind, accepted ? model : previousModel!);
            if (key && accepted && !scenePreview) cacheWrites.set(model, key);
            if (sampleKey && result.sampleCache) {
                try {
                    // Keep the new true labels even when the candidate model regresses.
                    // eslint-disable-next-line no-await-in-loop -- Persist before starting the next model.
                    await writeTrainingSamples(sampleKey, result.sampleCache);
                } catch (error) {
                    if (current()) change({ cacheNotice: String(error) });
                }
                if (!current()) return null;
            }
        }
        if (focus) {
            change({ refinement });
            if (currentModels && !installedRefinement) return null;
        }
        const ordered = kinds.map((kind): ProbeModel => {
            const artifact = artifacts.get(kind)!;
            const geometry = { ...artifact.geometry, diffuseReflectance: snapshot.diffuseReflectance };
            return { ...artifact, geometry, sourceKey: keys.get(kind) };
        });
        return { ordered, cacheWrites, source: missing.length ? 'trained' : 'cache' };
    }

    async function persist (cacheWrites: Map<ProbeModel, string>, current: Current): Promise<void> {
        for (const [artifact, key] of cacheWrites) {
            try {
                // eslint-disable-next-line no-await-in-loop -- Persist one trained model at a time.
                await writeModel(key, artifact);
            } catch (error) {
                if (current()) change({ cacheNotice: String(error) });
            }
            if (!current()) return;
        }
    }

    return {
        cancel (): void { cancelTraining?.(); },
        queueTraining,
        measureCapture,
        measureSourceKeys,
        loadTrainedModels,
        persist,
    };
}
