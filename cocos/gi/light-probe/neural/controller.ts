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
import { PointLight } from '../../../3d/lights/point-light-component';
import { Vec3, warn } from '../../../core';
import type { NeuralProbeVolume } from '../neural-probe-volume';
import type { NeuralSceneCapture } from '../neural-scene';
import type { LightProbesData } from '../light-probe';
import { isProbeModel, readModel, readTrainingSamples, sceneModelKeys, writeModel, writeTrainingSamples } from './cache';
import type { ProbeTrainingOptions, ProbeTrainingRecipes } from './cache';
import { isLocalCreatorPreview, saveProbeModelsInCreator } from './creator-preview';
import type { ProbeModelEditorReference } from './creator-preview';
import { createCPUProbeInference } from './cpu-inference';
import { createDynamicProbeBounce } from './dynamic-bounce';
import type { DynamicProbeBounce, DynamicProbeBounceStats } from './dynamic-bounce';
import { createExactProbeVisibility } from './exact-probe-visibility';
import { copyProbeSceneSnapshot, ProbeGeometryGuideClient } from './geometry-guide-client';
import type { ProbeGeometryStatistics } from './geometry-guide-client';
import { createProbeInference, probeInferenceBatchSize } from './inference';
import type { ProbeInference } from './inference';
import { isProbeLight, lightKind, sampleLight } from './light-sources';
import type { ProbeLight } from './light-sources';
import { readLocalProbeCorrections } from './local-probe-correction';
import type { LocalProbeCorrection } from './local-probe-correction';
import { accumulateProbeLighting, ProbeLocalReceivers } from './local-receivers';
import type { LocalReceiverLight } from './local-receivers';
import { deserializeProbeModels, readTrainingSourceKeys } from './model-asset';
import { createPointShadowSolver } from './point-shadow';
import type { NeuralPointShadow } from './point-shadow';
import { ProbeBounceStage } from './probe-bounce-stage';
import { createProbeDepthVisibility } from './probe-visibility';
import { decodeReceiverVisibilityPayload } from './receiver-visibility-cache';
import type { RuntimeProbeVisibility } from './probe-visibility';
import { openProbeWorker, supportsGeometryProbeWorker, usesPackagedGeometryWorker } from './probe-worker';
import { getSceneViewSubtleCrypto } from './scene-view-model-asset';
import type {
    ProbeLightKind, ProbeLightTrainingPath, ProbeModel, ProbePlacement, ProbePoint, ProbeSceneSnapshot, ProbeTrainingSampleCache,
} from './types';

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
    firstBounceMs?: number;
    firstBouncePublications?: number;
    captureDiagnostics?: unknown;
    model?: ProbeModel;
    models?: readonly ProbeModel[];
    modelSource?: ProbeModelSource;
    missingLightKinds?: readonly ProbeLightKind[];
    editorAsset?: ProbeModelEditorReference;
    editorSaveError?: string;
    modelNotice?: string;
    verification?: { values: number; maxError: number };
    inference?: { position: ProbePoint; kind: ProbeLightKind; lights: number; milliseconds: number; backend: ProbeInference['backend'] };
    dynamicIndirect?: Readonly<DynamicProbeBounceStats>;
    geometryGuidance?: ({ status: 'ready' } & ProbeGeometryStatistics) | { status: 'fallback'; reason: string };
    localProbeCorrection?: { phase: 'ready' | 'fallback'; correctedLights: number; reason?: string };
    localReceivers?: { boxes: number; milliseconds: number };
    planarReceivers?: { surfaces: number; milliseconds: number };
    coarsePlanarReceivers?: { surfaces: number; milliseconds: number };
    pointShadow?: { position: ProbePoint; milliseconds: number };
    error?: string;
    cacheNotice?: string;
    refinement?: {
        kind: ProbeLightKind;
        accepted: boolean;
        reusedSamples: number;
        newSamples: number;
        previousError: number | null;
        candidateError: number | null;
    }[];
}

export interface NeuralProbeController {
    readonly state: Readonly<NeuralProbeRuntimeState>;
    getSourceLights(): readonly Light[];
    getContributingLights(): readonly Light[];
    start(force?: boolean): Promise<void>;
    refineLightPath(poses: ProbeLightTrainingPath): Promise<boolean>;
    refreshEditorTraining(isCurrent: () => boolean, confirmCurrent?: () => boolean, force?: boolean): Promise<void>;
    cancelEditorTraining(): void;
    refreshLocalProbeCorrection(): void;
    refreshSurfaceCache(): Promise<boolean>;
    update(): void;
    dispose(): void;
}

interface LightSample {
    current: ReturnType<typeof sampleLight>;
    predicted?: { input: number[]; range?: number; radiance: Float32Array; partial?: boolean };
    epoch: number;
    correctionRange?: number;
}

interface ProbeEvaluation extends Pick<NonNullable<LightSample['current']>, 'input' | 'range' | 'outsideModel'> {
    light: ProbeLight;
    sample: LightSample;
    epoch: number;
}

interface ActiveModel {
    model: ProbeModel;
    inference: ProbeInference;
    pending?: ProbeEvaluation[];
    refinement?: { request: ProbeEvaluation; stage: ProbeBounceStage };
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
    positions: readonly ProbePoint[];
    geometryGuide?: ProbeGeometryGuideClient;
    receiverSnapshot?: ProbeSceneSnapshot;
    localCorrectionAsset?: NeuralProbeVolume['localProbeCorrectionAsset'];
    localCorrection?: {
        entries: ReadonlyMap<ProbeLightKind, LocalProbeCorrection>;
        scratch: Float32Array;
        correctedLights: number;
    };
    localCorrectionError?: string;
    localReceivers?: ProbeLocalReceivers;
    planarReceivers?: ProbeLocalReceivers;
    coarsePlanarReceivers?: ProbeLocalReceivers;
    pointShadow?: NeuralPointShadow;
    hasBaseLight: boolean;
    dynamic?: {
        bounce: DynamicProbeBounce;
        combined: Float32Array;
        nextUpdate: number;
    };
    dirty: boolean;
}

type WorkerProbeModel = Omit<ProbeModel, 'weights' | 'validation'> & {
    weights: Float32Array | ArrayBuffer;
    validation: { position: number[]; expected: Float32Array | ArrayBuffer }[];
};

type TrainingMessage =
    | { type: 'progress'; phase: string; progress: number }
    | { type: 'result'; artifact: WorkerProbeModel; sampleCache?: ProbeTrainingSampleCache }
    | { type: 'error'; message: string };

const packagedTrainingWorker = MINIGAME || RUNTIME_BASED;
const autoRetrainDelayMs = 750;
const dynamicUpdateIntervalMs = 1000 / 30;
const staleModelNotice = 'The scene or materials used for training have changed. Retrain and save the model.';
let trainingTail = Promise.resolve();

function queueTraining (run: () => Promise<LoadedProbeModels | null>): Promise<LoadedProbeModels | null> {
    const training = trainingTail.then(run);
    trainingTail = training.then(() => undefined, () => undefined);
    return training;
}

function same (a: readonly number[], b: readonly number[]): boolean {
    return a.length === b.length && a.every((value, i) => value === b[i]);
}

function calculateCoefficients (field: ActiveField): Float32Array | null {
    const { coefficients, localCorrection } = field;
    coefficients.fill(0);
    let hasLight = false;
    if (localCorrection) localCorrection.correctedLights = 0;
    for (const [light, { current, predicted }] of field.samples) {
        if (!current || !predicted) continue;
        hasLight = true;
        const correction = localCorrection?.entries.get(lightKind(light));
        let { radiance } = predicted;
        if (localCorrection && correction && 'range' in light && light.range === correction.range
            && correction.apply(predicted.input, radiance, localCorrection.scratch)) {
            radiance = localCorrection.scratch;
            ++localCorrection.correctedLights;
        }
        accumulateProbeLighting(coefficients, radiance, current.tint);
    }
    field.hasBaseLight = hasLight;
    const dynamic = field.dynamic;
    if (dynamic) {
        const reflected = dynamic.bounce.coefficients;
        for (let i = 0; i < coefficients.length; ++i) dynamic.combined[i] = coefficients[i] + reflected[i];
    }
    const hasBounce = !!dynamic?.bounce.stats.activeProbes;
    return hasLight || hasBounce ? dynamic?.combined ?? coefficients : null;
}

function publish (field: ActiveField): boolean {
    if (!field.data || !field.dirty) return false;
    field.dirty = false;
    field.data.setRuntimeCoefficients(calculateCoefficients(field));
    return true;
}

function destroyModels (models: Map<ProbeLightKind, ActiveModel> | undefined): void {
    if (!models) return;
    for (const item of models.values()) {
        item.refinement?.stage.abort();
        item.inference.destroy();
    }
}

function destroyField (field: ActiveField | null): void {
    if (field) destroyLocalReceivers(field);
    field?.geometryGuide?.destroy();
    destroyModels(field?.models);
}

function destroyLocalReceivers (field: ActiveField): void {
    if (field.localReceivers) {
        field.localReceivers.dispose();
        field.localReceivers = undefined;
        field.data?.setRuntimeLocalReceivers(null);
    }
    if (field.planarReceivers) {
        field.planarReceivers.dispose();
        field.planarReceivers = undefined;
        field.data?.setRuntimePlanarReceivers(null);
    }
    if (field.coarsePlanarReceivers) {
        field.coarsePlanarReceivers.dispose();
        field.coarsePlanarReceivers = undefined;
        field.data?.setRuntimeCoarsePlaneReceivers(null);
    }
    if (field.pointShadow) {
        field.pointShadow.dispose();
        field.pointShadow = undefined;
        if (field.data) field.data.runtimePointShadow = null;
    }
}

export function createNeuralProbeController (volume: NeuralProbeVolume, onScenePreviewUpdated?: () => void): NeuralProbeController {
    const scenePreview = !!onScenePreviewUpdated;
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
    let editorTraining = false;
    let cancelTraining: (() => void) | null = null;
    let cancelDebounce: (() => void) | null = null;
    let generation = 0;
    let disposed = false;
    const pendingGuides = new Set<ProbeGeometryGuideClient>();
    let surfaceCacheRevision = 0;
    let pendingSurfaceCacheGuide: ProbeGeometryGuideClient | undefined;

    const change = (patch: Partial<NeuralProbeRuntimeState>): void => { state = { ...state, ...patch }; };

    function modelCorrectionState (field: ActiveField): NeuralProbeRuntimeState['localProbeCorrection'] {
        if (field.localCorrection) return { phase: 'ready', correctedLights: field.localCorrection.correctedLights };
        if (field.localCorrectionError) return { phase: 'fallback', correctedLights: 0, reason: field.localCorrectionError };
        return undefined;
    }

    function configureLocalProbeCorrection (field: ActiveField): void {
        const asset = volume.geometryGuidedIndirect ? null : volume.localProbeCorrectionAsset;
        if ((field.localCorrectionAsset ?? null) === asset) return;
        field.localCorrectionAsset = asset;
        field.localCorrection = undefined;
        field.localCorrectionError = undefined;
        field.dirty = true;
        if (!asset) return;
        try {
            const entries = readLocalProbeCorrections(asset.json, Array.from(field.models.values(), ({ model }) => model));
            field.localCorrection = { entries, scratch: new Float32Array(field.coefficients.length), correctedLights: 0 };
        } catch (error) {
            field.localCorrectionError = String(error);
            warn(`[NeuralProbe] Local probe correction unavailable. ${String(error)}`);
        }
    }

    function publishField (field: ActiveField): void {
        if (!publish(field)) return;
        if (field === active) {
            const localProbeCorrection = modelCorrectionState(field);
            const before = state.localProbeCorrection;
            if (localProbeCorrection?.phase !== before?.phase || localProbeCorrection?.correctedLights !== before?.correctedLights
                || localProbeCorrection?.reason !== before?.reason) change({ localProbeCorrection });
        }
        onScenePreviewUpdated?.();
    }

    function updateDynamicField (field: ActiveField, lights: readonly ProbeLight[]): void {
        if (JSB || (!volume.dynamicIndirectLighting && !field.dynamic)) return;
        const { data } = field;
        const root = volume.node.scene;
        if (!data || !root) return;
        if (!volume.dynamicIndirectLighting) {
            if (!field.dynamic) return;
            const indices = field.dynamic.bounce.clear();
            field.dynamic = undefined;
            change({ dynamicIndirect: undefined });
            if (!field.dirty && indices.length) {
                if (field.hasBaseLight) data.updateRuntimeCoefficients(field.coefficients, indices);
                else data.setRuntimeCoefficients(null);
                onScenePreviewUpdated?.();
            }
            return;
        }

        const now = performance.now();
        const dynamic = field.dynamic ??= {
            bounce: createDynamicProbeBounce(field.positions),
            combined: field.coefficients.slice(),
            nextUpdate: 0,
        };
        if (now < dynamic.nextUpdate) return;
        dynamic.nextUpdate = now + dynamicUpdateIntervalMs;
        const { bounce, combined } = dynamic;
        const indices = bounce.update(root, lights, volume.indirectIntensity, lightIndirectScale, volume.matchSceneExposure);
        change({ dynamicIndirect: { ...bounce.stats } });
        if (!indices.length || field.dirty) return;
        if (!field.hasBaseLight && !bounce.stats.activeProbes) {
            data.setRuntimeCoefficients(null);
        } else {
            const stride = 27; // Nine RGB spherical harmonics per probe.
            for (const index of indices) {
                const start = index * stride;
                for (let i = start; i < start + stride; ++i) combined[i] = field.coefficients[i] + bounce.coefficients[i];
            }
            if (data.hasRuntimeCoefficients) data.updateRuntimeCoefficients(combined, indices);
            else data.setRuntimeCoefficients(combined);
        }
        onScenePreviewUpdated?.();
    }

    function sources (): ProbeLight[] {
        const configured = volume.lights.length ? volume.lights : volume.light ? [volume.light] : discovered;
        const scene = volume.node.scene;
        return Array.from(new Set(configured.filter(isProbeLight).filter((light) => light.isValid && light.node.scene === scene)));
    }

    function lightIndirectScale (light: ProbeLight): number {
        return volume.getLightIndirectScale(light);
    }

    function syncSamples (field: ActiveField, lights: ProbeLight[]): void {
        const remaining = new Set(field.samples.keys());
        for (const light of lights) {
            const item = field.models.get(lightKind(light));
            if (!item) continue;
            remaining.delete(light);
            const intensity = volume.indirectIntensity * lightIndirectScale(light);
            const next = sampleLight(light, item.model.lightDomain, intensity, !!field.geometryGuide, volume.matchSceneExposure);
            const correctionRange = field.localCorrection && 'range' in light ? light.range : undefined;
            const existing = field.samples.get(light);
            if (!existing) {
                if (next) field.samples.set(light, { current: next, epoch: 0, correctionRange });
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
            if (!existing.current && existing.predicted
                && (!same(existing.predicted.input, next.input) || existing.predicted.range !== next.range)) {
                existing.predicted = undefined;
            }
            if (!existing.current || !same(existing.current.tint, next.tint) || existing.correctionRange !== correctionRange) field.dirty = true;
            existing.correctionRange = correctionRange;
            existing.current = next;
        }
        for (const light of remaining) {
            field.samples.delete(light);
            field.dirty = true;
        }
    }

    function matchesPose (field: ActiveField, request: ProbeEvaluation): boolean {
        const { sample, light, epoch, input, range } = request;
        return field.samples.get(light) === sample && sample.epoch === epoch && !!sample.current
            && sample.current.range === range && same(sample.current.input, input);
    }

    async function evaluateGroup (
        field: ActiveField,
        kind: ProbeLightKind,
        item: ActiveModel,
        group: ProbeEvaluation[],
        current: () => boolean,
        report: (firstBounce: boolean) => void,
    ): Promise<Array<Float32Array | undefined>> {
        const guide = field.geometryGuide;
        if (!guide) return item.inference.run(group.map(({ input }) => input));

        const poses = group.map(({ input, range }) => ({ input, kind, range, prediction: undefined as Float32Array | undefined }));
        const inDomain: number[] = [];
        if (!item.failed) {
            for (const [index, { outsideModel }] of group.entries()) {
                if (!outsideModel) inDomain.push(index);
            }
        }
        if (inDomain.length) {
            try {
                const predicted = await item.inference.run(inDomain.map((index) => group[index].input));
                for (const [result, index] of inDomain.entries()) poses[index].prediction = predicted[result];
            } catch (error) {
                if (!current()) return [];
                item.failed = true;
                warn(`Neural probe inference failed. Geometry-guided indirect lighting will use the geometry contribution. ${String(error)}`);
            }
        }
        if (!current()) return [];
        try {
            // Activation and multi-lamp batches keep one complete result. During motion the
            // packaged Worker can instead refine one moving lamp per model kind after drawing.
            let values: Float32Array[];
            if (usesPackagedGeometryWorker && guide.supportsDeferredBounces && field.data && item.pending?.length === 1) {
                const request = group[0];
                const { sample, light, epoch, range, input } = request;
                const stage = new ProbeBounceStage();
                const publishFirst = async (radiance: Float32Array): Promise<boolean> => {
                    if (!current() || field.geometryGuide !== guide) return false;
                    syncSamples(field, sources());
                    if (field.samples.get(light) !== sample || !sample.current || sample.epoch !== epoch) return false;
                    const matched = matchesPose(field, request);
                    const last = sample.predicted;
                    if (!matched && last && last.range === sample.current.range && same(last.input, sample.current.input)) return false;
                    // Accept a completed first bounce even on a slow device. A moving lamp can
                    // otherwise invalidate every result before a single one reaches the screen.
                    sample.predicted = { input, range, radiance, partial: true };
                    field.dirty = true;
                    item.refinement = { request, stage };
                    report(true);
                    publishField(field);
                    if (!matched) {
                        stage.abort();
                        return false;
                    }
                    await stage.waitForDraw();
                    if (!current() || field.geometryGuide !== guide) return false;
                    syncSamples(field, sources());
                    return matchesPose(field, request);
                };
                const result = await guide.evaluateProgressively(poses[0], field.coefficients.length, publishFirst, stage);
                if (!result || !current() || field.geometryGuide !== guide) return [];
                syncSamples(field, sources());
                if (item.refinement && !matchesPose(field, request)) return [];
                values = [result];
            } else {
                values = await guide.evaluate(poses, field.coefficients.length);
            }
            if (field.geometryGuide !== guide) return [];
            const status = state.geometryGuidance;
            if (current() && field === active && status?.status === 'ready' && status.backend !== guide.backend) {
                change({ geometryGuidance: { ...status, backend: guide.backend, backendReason: guide.backendReason } });
            }
            return values;
        } catch (error) {
            if (field.geometryGuide !== guide) return [];
            if (current() && field.geometryGuide === guide) {
                field.geometryGuide = undefined;
                destroyLocalReceivers(field);
                guide.destroy();
                const reason = String(error);
                change({
                    geometryGuidance: { status: 'fallback', reason },
                    localReceivers: undefined,
                    planarReceivers: undefined,
                    coarsePlanarReceivers: undefined,
                    pointShadow: undefined,
                });
                warn(`Geometry-guided indirect lighting reverted to the trained probe model. ${reason}`);
            }
            return poses.map(({ prediction }) => prediction);
        }
    }

    async function infer (field: ActiveField, kind: ProbeLightKind, item: ActiveModel, current: () => boolean): Promise<void> {
        if (item.pending) {
            if (!item.refinement || matchesPose(field, item.refinement.request)) return;
            item.refinement.stage.abort();
            item.refinement = undefined;
            item.pending = undefined;
        }
        if (item.failed && !field.geometryGuide) return;
        const batch: ProbeEvaluation[] = [];
        for (const [light, sample] of field.samples) {
            const { current, predicted } = sample;
            if (current && lightKind(light) === kind
                && (!predicted || predicted.partial || !same(predicted.input, current.input) || predicted.range !== current.range)) {
                batch.push({ light, sample, input: current.input, range: current.range, outsideModel: current.outsideModel, epoch: sample.epoch });
            }
        }
        if (!batch.length) return;
        item.pending = batch;
        const isCurrent = (): boolean => item.pending === batch && current();
        const started = performance.now();
        const report = (firstBounce: boolean): void => {
            const [x, y, z] = batch[0].input;
            const milliseconds = performance.now() - started;
            change({
                inference: { position: [x, y, z], kind, lights: batch.length, milliseconds, backend: item.inference.backend },
                ...(firstBounce && { firstBounceMs: milliseconds, firstBouncePublications: (state.firstBouncePublications ?? 0) + 1 }),
            });
        };
        try {
            for (let i = 0; i < batch.length; i += probeInferenceBatchSize) {
                const group = batch.slice(i, i + probeInferenceBatchSize);
                // eslint-disable-next-line no-await-in-loop -- Reuse inference resources across batches.
                const values = await evaluateGroup(field, kind, item, group, isCurrent, report);
                if (!isCurrent() || !values.length) return;
                // The lamp can be disabled or leave the domain while results are in flight.
                syncSamples(field, sources());
                for (const [index, { light, sample, input, range, epoch }] of group.entries()) {
                    if (field.samples.get(light) !== sample || !sample.current || sample.epoch !== epoch) continue;
                    const radiance = values[index];
                    if (!radiance) continue;
                    if (!radiance.every(Number.isFinite)) throw new Error('Neural probe inference produced non-finite coefficients.');
                    sample.predicted = { input, range: field.geometryGuide ? range : undefined, radiance };
                    field.dirty = true;
                }
                publishField(field);
            }
            report(false);
        } catch (error) {
            if (isCurrent()) {
                if (!field.data) throw error;
                item.failed = true;
                for (const [light, sample] of field.samples) {
                    if (lightKind(light) === kind) sample.predicted = undefined;
                }
                field.dirty = true;
                publishField(field);
                const allFailed = Array.from(field.models.values()).every((model) => model.failed);
                change({ error: String(error), phase: allFailed && !preparing ? 'error' : state.phase });
            }
        } finally {
            if (item.pending === batch) {
                item.refinement = undefined;
                item.pending = undefined;
            }
        }
    }

    function tick (field: ActiveField, lights: ProbeLight[], current = (): boolean => !disposed && active === field): Promise<void>[] {
        syncSamples(field, lights);
        updateDynamicField(field, lights);
        publishField(field);
        updateLocalReceivers(field);
        updatePointShadow(field, lights);
        return Array.from(field.models, ([kind, item]) => infer(field, kind, item, current));
    }

    function updatePointShadow (field: ActiveField, lights: ProbeLight[]): void {
        const { data, pointShadow } = field;
        if (!data || !pointShadow) return;
        const light = volume.geometryPointShadows
            ? lights.find((candidate): candidate is PointLight => candidate instanceof PointLight
                && candidate.enabledInHierarchy && candidate.visibility !== 0 && !candidate.baked && candidate.range > 0) : undefined;
        data.runtimePointShadow = light ? pointShadow : null;
        if (!light) {
            pointShadow.setLight(null);
            return;
        }
        const { x, y, z } = light.node.worldPosition;
        pointShadow.setLight({ id: light.uuid, position: [x, y, z], range: light.range });
    }

    function updateLocalReceivers (field: ActiveField): void {
        if (!field.localReceivers && !field.planarReceivers && !field.coarsePlanarReceivers) return;
        const poses: LocalReceiverLight[] = [];
        // The local solve models static geometry. Preserve the existing combined field while movable bounce is enabled.
        if (!volume.dynamicIndirectLighting) {
            for (const [light, { current }] of field.samples) {
                if (current) poses.push({ id: light.uuid, input: current.input, kind: lightKind(light), range: current.range, tint: current.tint });
            }
        }
        field.localReceivers?.setLights(poses);
        field.planarReceivers?.setPlanarQuality(volume.surfaceLightingQuality);
        field.planarReceivers?.setLights(poses);
        field.coarsePlanarReceivers?.setLights(poses);
    }

    function train (
        snapshot: ProbeSceneSnapshot,
        placement: ProbePlacement,
        kind: ProbeLightKind,
        recipe: ProbeTrainingOptions,
        options: {
            sampleCache?: ProbeTrainingSampleCache;
            focusPoses?: readonly number[][];
            previous?: ProbeModel;
            fixedPlacement?: ProbeModel['placement'];
        },
    ): Promise<{ model: ProbeModel; sampleCache?: ProbeTrainingSampleCache }> {
        change({ phase: 'worker', progress: 0, trainingRuns: state.trainingRuns + 1 });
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
                    const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
                        ? error.message : 'Neural probe Worker failed.';
                    fail(new Error(message));
                });
                trackProgress();
                const { sampleCache, focusPoses, previous, fixedPlacement } = options;
                const trainingOptions = packagedTrainingWorker ? { ...recipe, lightKind: kind } : {
                    ...recipe,
                    lightKind: kind,
                    captureSamples: true,
                    sampleCache,
                    focusPoses,
                    previousWeights: previous?.weights,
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

    async function loadModels (
        placement: ProbePlacement,
        kinds: ProbeLightKind[],
        recipes: ProbeTrainingRecipes,
        force: boolean,
        automatic: boolean,
        current: () => boolean,
    ): Promise<LoadedProbeModels | null> {
        if (!force && volume.modelAsset) {
            change({ phase: 'asset' });
            const asset = volume.modelAsset;
            const savedKeys = automatic ? readTrainingSourceKeys(asset.json) : null;
            if (savedKeys) {
                let captured: { scene: NeuralSceneCapture; keys: Map<ProbeLightKind, string> } | undefined;
                try {
                    const capturedScene = await measureCapture(current);
                    if (!current() || volume.modelAsset !== asset) return null;
                    const allKinds = Array.from(new Set([...kinds, ...Array.from(savedKeys.keys())]));
                    const keys = await measureSourceKeys(capturedScene.snapshot, placement, allKinds, recipes, current);
                    if (!current() || volume.modelAsset !== asset) return null;
                    captured = { scene: capturedScene, keys };
                } catch (error) {
                    if (!current() || volume.modelAsset !== asset) return null;
                    change({ modelNotice: `Creator could not verify the saved model against the scene. ${String(error)}` });
                }
                if (captured) {
                    const { keys } = captured;
                    if (Array.from(savedKeys).some(([kind, key]) => keys.get(kind) !== key)) {
                        discardAsset(staleModelNotice);
                        return loadTrainedModels(placement, kinds, recipes, false, current, captured);
                    }
                }
            }

            let models: Map<ProbeLightKind, ProbeModel>;
            try {
                models = deserializeProbeModels(asset.json, placement, volume.getLightDomain());
            } catch (error) {
                if (PREVIEW && !JSB) {
                    discardAsset('The saved model does not match this probe volume. Retrain and save the model.');
                    change({ error: String(error) });
                    return null;
                }
                throw error;
            }
            if (!scenePreview && PREVIEW && !JSB && !savedKeys) {
                try {
                    change({ phase: 'asset-check' });
                    const freshness = await volume.checkTrainingSources(models);
                    if (!current() || volume.modelAsset !== asset) return null;
                    if (freshness === 'stale') {
                        discardAsset(staleModelNotice);
                        return null;
                    }
                    if (freshness === 'unverified') {
                        change({ modelNotice: 'This model has no training fingerprint. Retrain and save to enable freshness checks.' });
                    }
                } catch (error) {
                    if (!current() || volume.modelAsset !== asset) return null;
                    change({ modelNotice: `Creator could not verify the saved model against the scene. ${String(error)}` });
                }
            }
            const missingLightKinds = kinds.filter((kind) => !models.has(kind));
            const ordered = kinds.filter((kind) => models.has(kind)).map((kind) => models.get(kind)!);
            change({ missingLightKinds });
            const missingNotice = 'The saved asset lacks a model for a configured light type. Retrain and save the model.';
            if (!ordered.length) {
                if (PREVIEW && !JSB) {
                    discardAsset(missingNotice);
                    return null;
                }
                throw new Error(`The probe model asset has no model for the configured light kinds: ${missingLightKinds.join(', ')}.`);
            }
            if (PREVIEW && !JSB && missingLightKinds.length) change({ modelNotice: missingNotice });
            return { ordered, cacheWrites: new Map(), source: 'asset' };
        }
        if (scenePreview) return null;
        if (JSB) throw new Error('Native neural probes require a model trained in Creator.');
        return loadTrainedModels(placement, kinds, recipes, force, current);
    }

    async function loadTrainedModels (
        placement: ProbePlacement,
        kinds: ProbeLightKind[],
        recipes: ProbeTrainingRecipes,
        force: boolean,
        current: () => boolean,
        captured?: { scene: NeuralSceneCapture; keys: Map<ProbeLightKind, string> },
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
                for (const [i, artifact] of cached.entries()) if (artifact) artifacts.set(kinds[i], artifact);
                change({ cacheHit: artifacts.size === kinds.length, cacheReadMs: performance.now() - readStarted });
            }
        } catch (error) {
            if (current()) change({ cacheNotice: String(error) });
        }
        if (!current()) return null;

        const previous = focus && active?.models;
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
            let sampleCache: ProbeTrainingSampleCache | undefined;
            if (key && !packagedTrainingWorker) {
                const readStarted = performance.now();
                try {
                    // eslint-disable-next-line no-await-in-loop -- Keep at most one corpus in main-thread memory.
                    sampleCache = await readTrainingSamples(key);
                } catch (error) {
                    if (current()) change({ cacheNotice: String(error) });
                }
                if (!current()) return null;
                change({ cacheReadMs: state.cacheReadMs + performance.now() - readStarted });
            }
            const previousModel = currentModels?.get(kind)?.model;
            const workerStarted = performance.now();
            // eslint-disable-next-line no-await-in-loop -- Fit one model at a time to bound worker memory.
            const result = await train(input, placement, kind, recipe, {
                sampleCache,
                focusPoses: focus?.get(kind),
                previous: previousModel,
                fixedPlacement,
            });
            if (!current()) return null;
            change({ workerMs: state.workerMs + performance.now() - workerStarted });
            const trained = result.model;
            const model = { ...trained, training: { ...trained.training, sampleBudget: recipe.trainingCount } };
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
            if (key && result.sampleCache) {
                try {
                    // Keep the new true labels even when the candidate model regresses.
                    // eslint-disable-next-line no-await-in-loop -- Persist before starting the next model.
                    await writeTrainingSamples(key, result.sampleCache);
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
        const ordered = kinds.map((kind): ProbeModel => ({ ...artifacts.get(kind)!, sourceKey: keys.get(kind) }));
        return { ordered, cacheWrites, source: missing.length ? 'trained' : 'cache' };
    }

    function discardAsset (notice: string): void {
        volume.clearRuntimeProbeField();
        destroyField(active);
        active = null;
        change({ phase: 'stale', modelNotice: notice, model: undefined, models: undefined, modelSource: undefined, dynamicIndirect: undefined });
    }

    async function prepare (id: number, kinds: ProbeLightKind[], force: boolean, automatic: boolean): Promise<void> {
        const started = performance.now();
        const asset = volume.modelAsset;
        const current = (): boolean => !disposed && generation === id
            && (!automatic || (volume.autoRetrainOnEdit && volume.modelAsset === asset));
        const placement = volume.getProbePlacement();
        const recipes = volume.getTrainingRecipes();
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
            refinement: undefined,
            modelNotice: force ? state.modelNotice : undefined,
        });
        const needsWorkerSlot = automatic || (!JSB && !scenePreview && (force || !volume.modelAsset));
        if (needsWorkerSlot) change({ phase: 'worker-queue' });
        // Hold one slot across capture and training, so queued volumes retain no scene buffers.
        const load = (): Promise<LoadedProbeModels | null> => (current()
            ? loadModels(placement, kinds, recipes, force, automatic, current)
            : Promise.resolve(null));
        const loaded = await (needsWorkerSlot ? queueTraining(load) : load());
        if (!loaded || !current()) return;
        await activate(loaded, current, started);
    }

    async function prepareGeometryGuide (
        positions: readonly ProbePoint[],
        current: () => boolean,
        previous?: ProbeSceneSnapshot,
        opened?: (client: ProbeGeometryGuideClient) => void,
    ): Promise<{
        client?: ProbeGeometryGuideClient;
        visibility?: RuntimeProbeVisibility;
        receiverSnapshot?: ProbeSceneSnapshot;
        status?: NeuralProbeRuntimeState['geometryGuidance'];
    }> {
        if (!volume.geometryGuidedIndirect) return {};
        if (!supportsGeometryProbeWorker()) {
            return { status: { status: 'fallback', reason: 'Geometry-guided indirect lighting requires a supported Worker.' } };
        }
        let client: ProbeGeometryGuideClient | undefined;
        try {
            const snapshot = previous ? copyProbeSceneSnapshot(previous) : (await volume.captureScene(() => !current())).snapshot;
            if (!current()) return {};
            if (!snapshot.positions.length) throw new Error('No static training geometry is available.');
            client = new ProbeGeometryGuideClient(openProbeWorker(volume.workerScriptPath));
            pendingGuides.add(client);
            opened?.(client);
            const { min, max } = volume.getWorldBounds();
            const receiverDistance = Vec3.distance(min, max) * 1.001;
            // The primary guide takes ownership of the captured buffers. Keep a copy for the lazy box solver.
            const receiverSnapshot = previous ?? copyProbeSceneSnapshot(snapshot);
            const surfaceCache = volume.copySurfaceCacheBytes() ?? null;
            const { statistics, visibility, occluders } = await client.prepare(snapshot, positions, receiverDistance, { surfaceCache });
            if (!current()) {
                client.destroy();
                return {};
            }
            const worldPositions = positions.map(([x, y, z]) => new Vec3(x, y, z));
            const receiverAsset = volume.receiverVisibilityCacheAsset;
            const receiverCache = receiverAsset?.validate()
                ? await decodeReceiverVisibilityPayload(receiverAsset.buffer(), client.decodeReceiverVisibilityCache.bind(client)) : undefined;
            if (!current()) {
                client.destroy();
                return {};
            }
            const query = occluders
                ? createExactProbeVisibility(worldPositions, occluders, receiverCache)
                : createProbeDepthVisibility(worldPositions, visibility);
            const receiverVisibility = occluders ? 'triangles' : 'depth';
            return { client, visibility: query, receiverSnapshot, status: { status: 'ready', ...statistics, receiverVisibility } };
        } catch (error) {
            client?.destroy();
            if (!current()) return {};
            const reason = String(error);
            warn(`Geometry-guided indirect lighting could not prepare the static scene. ${reason}`);
            return { status: { status: 'fallback', reason } };
        } finally {
            if (client) pendingGuides.delete(client);
        }
    }

    function createLocalReceiverGuide (
        snapshot: ProbeSceneSnapshot,
        planar: boolean | 'coarse',
        cached: boolean,
    ): ConstructorParameters<typeof ProbeLocalReceivers>[0] & { dispose(): void } {
        let client: ProbeGeometryGuideClient | undefined;
        return {
            async prepareReceivers (positions, sites, raysPerSite): Promise<void> {
                if (!client) {
                    client = new ProbeGeometryGuideClient(openProbeWorker(volume.workerScriptPath));
                    // WeChat's logical sessions can borrow a compatible cache already decoded by the primary guide.
                    const cache = cached ? (usesPackagedGeometryWorker ? undefined : volume.copySurfaceCacheBytes(true)) : null;
                    await client.prepareReceiverScene(copyProbeSceneSnapshot(snapshot), cache);
                }
                if (planar) await client.preparePlanarReceivers(sites, raysPerSite);
                else await client.prepareReceivers(positions);
            },
            evaluateReceivers: (poses, coefficientCount) => (planar
                ? client!.evaluatePlanarReceivers(poses, coefficientCount) : client!.evaluateReceivers(poses, coefficientCount)),
            dispose: () => client?.destroy(),
        };
    }

    function createLocalReceiverSolver (
        snapshot: ProbeSceneSnapshot,
        planar: boolean | 'coarse',
        cached: boolean,
        onUpdated: (surfaces: number, milliseconds: number) => void,
    ): ProbeLocalReceivers {
        const { min, max } = volume.getWorldBounds();
        const guide = createLocalReceiverGuide(snapshot, planar, cached);
        const center = Vec3.lerp(new Vec3(), min, max, 0.5);
        const area = (Vec3.distance(min, max) * 0.02) ** 2;
        return new ProbeLocalReceivers(guide, center, onUpdated, guide.dispose, planar, area, usesPackagedGeometryWorker);
    }

    async function refreshSurfaceCache (): Promise<boolean> {
        if (disposed || !volume.geometryGuidedIndirect) return false;
        const revision = ++surfaceCacheRevision;
        pendingSurfaceCacheGuide?.destroy();
        pendingSurfaceCacheGuide = undefined;
        const field = active;
        if (!field?.geometryGuide) {
            // Restart the bound-model initialization if its first capture was still running.
            if (!field && preparing && !editorTraining && volume.modelAsset) await start();
            return revision === surfaceCacheRevision && state.geometryGuidance?.status === 'ready';
        }
        const current = (): boolean => !disposed && active === field && revision === surfaceCacheRevision;
        const savedSnapshot = scenePreview ? undefined : field.receiverSnapshot;
        const prepared = await prepareGeometryGuide(field.positions, current, savedSnapshot, (client) => {
            pendingSurfaceCacheGuide = client;
        });
        if (!current()) {
            prepared.client?.destroy();
            return false;
        }
        pendingSurfaceCacheGuide = undefined;
        const { client, visibility, receiverSnapshot, status } = prepared;
        if (!client || !visibility || !receiverSnapshot || status?.status !== 'ready') return false;
        const previous = field.geometryGuide;
        field.geometryGuide = client;
        field.receiverSnapshot = receiverSnapshot;
        // A cache switch on the same triangles leaves interpolation and local receiver registrations intact.
        if (!savedSnapshot) field.data?.setRuntimeMovableVisibility(visibility);
        const cached = !!status.surfaceCache;
        for (const [receiver, planar] of [
            [field.localReceivers, false], [field.planarReceivers, true], [field.coarsePlanarReceivers, 'coarse'],
        ] as const) {
            if (receiver) {
                const guide = createLocalReceiverGuide(receiverSnapshot, planar, cached);
                receiver.replaceGuide(guide, guide.dispose);
            }
        }
        previous?.destroy();
        change({ geometryGuidance: status });
        onScenePreviewUpdated?.();
        return true;
    }

    async function activate (
        loaded: LoadedProbeModels,
        current: () => boolean,
        started: number,
        confirmEditorInput?: () => boolean,
    ): Promise<void> {
        const { ordered, cacheWrites, source } = loaded;

        const models = new Map<ProbeLightKind, ActiveModel>();
        let preparedGuide: Awaited<ReturnType<typeof prepareGeometryGuide>> = {};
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
                const inference = scenePreview ? createCPUProbeInference(artifact) : createProbeInference(artifact);
                models.set(artifact.lightKind ?? 'omni', { model: artifact, inference, failed: false });
            }
            if (!scenePreview && volume.verifyInference) {
                let maxError = 0;
                let values = 0;
                for (const item of models.values()) {
                    const verified = { count: 0, maxError: 0 };
                    // eslint-disable-next-line no-await-in-loop -- Keep verification readbacks sequential.
                    await item.inference.run(item.model.validation.map(({ position }) => position), (actual) => {
                        let error = 0;
                        let count = 0;
                        for (const [i, { expected }] of item.model.validation.entries()) {
                            for (let j = 0; j < expected.length; ++j) {
                                error = Math.max(error, Math.abs(actual[i][j] - expected[j]));
                                ++count;
                            }
                        }
                        if (!(error < 1e-4)) throw new Error('Neural probe inference parity check failed.');
                        verified.maxError = error;
                        verified.count = count;
                    });
                    if (!current()) return;
                    maxError = Math.max(maxError, verified.maxError);
                    values += verified.count;
                }
                if (!values) throw new Error('Neural probe inference parity check has no samples.');
                change({ verification: { values, maxError } });
            }
            if (volume.geometryGuidedIndirect) {
                preparedGuide = await prepareGeometryGuide(positions, current);
                if (!current()) return;
            }
            const next: ActiveField = {
                data: null,
                models,
                samples: new Map(),
                coefficients: new Float32Array(model.layers[3]),
                positions,
                geometryGuide: preparedGuide.client,
                receiverSnapshot: volume.surfaceCacheAsset?.validate() ? preparedGuide.receiverSnapshot : undefined,
                hasBaseLight: false,
                dirty: true,
            };
            configureLocalProbeCorrection(next);
            // Keep the old field live while the replacement's first GPU results are pending.
            await Promise.all(tick(next, sources(), () => initializing && current()));
            if (!current()) return;
            const lights = sources();
            syncSamples(next, lights);
            const worldPositions = positions.map((p) => new Vec3(p[0], p[1], p[2]));
            const sourceKeys = ordered.every((artifact) => !!artifact.sourceKey)
                ? ordered.map((artifact) => artifact.sourceKey!) : [];
            if (confirmEditorInput) {
                const root = volume.node.scene;
                let dynamicIndirect: Readonly<DynamicProbeBounceStats> | undefined;
                if (volume.dynamicIndirectLighting && root) {
                    const bounce = createDynamicProbeBounce(positions);
                    bounce.update(root, lights, volume.indirectIntensity, lightIndirectScale, volume.matchSceneExposure);
                    next.dynamic = { bounce, combined: next.coefficients.slice(), nextUpdate: 0 };
                    dynamicIndirect = { ...bounce.stats };
                }
                if (!confirmEditorInput()) return;
                // Install coefficients together with topology; failures before registration leave the old field active.
                next.data = volume.applyPositions(worldPositions, calculateCoefficients(next), sourceKeys);
                next.dirty = false;
                change({ dynamicIndirect });
            } else {
                next.data = volume.applyPositions(worldPositions, undefined, sourceKeys);
                change({ dynamicIndirect: undefined });
                publishField(next);
            }
            if (next.geometryGuide && preparedGuide.visibility) {
                next.data.setRuntimeMovableVisibility(preparedGuide.visibility);
            }
            if (next.geometryGuide && preparedGuide.receiverSnapshot) {
                const { receiverSnapshot, status } = preparedGuide;
                const cached = status?.status === 'ready' && !!status.surfaceCache;
                next.localReceivers = createLocalReceiverSolver(receiverSnapshot, false, cached, (boxes, milliseconds) => {
                    if (disposed || active !== next) return;
                    change({ localReceivers: { boxes, milliseconds } });
                    onScenePreviewUpdated?.();
                });
                next.data.setRuntimeLocalReceivers(next.localReceivers);
                next.planarReceivers = createLocalReceiverSolver(receiverSnapshot, true, cached, (surfaces, milliseconds) => {
                    if (disposed || active !== next) return;
                    change({ planarReceivers: { surfaces, milliseconds } });
                    onScenePreviewUpdated?.();
                });
                next.data.setRuntimePlanarReceivers(next.planarReceivers);
                next.coarsePlanarReceivers = createLocalReceiverSolver(receiverSnapshot, 'coarse', cached, (surfaces, milliseconds) => {
                    if (disposed || active !== next) return;
                    change({ coarsePlanarReceivers: { surfaces, milliseconds } });
                    onScenePreviewUpdated?.();
                });
                next.data.setRuntimeCoarsePlaneReceivers(next.coarsePlanarReceivers);
                next.pointShadow = createPointShadowSolver(copyProbeSceneSnapshot(receiverSnapshot), (pose, milliseconds) => {
                    if (disposed || active !== next) return;
                    change({ pointShadow: pose ? { position: pose.position, milliseconds } : undefined });
                    onScenePreviewUpdated?.();
                }, volume.workerScriptPath);
            }
            destroyField(active);
            active = next;
            // Asset selection may change while the initial inference is pending.
            configureLocalProbeCorrection(next);
            publishField(next);
            installed = true;
            change({ localReceivers: undefined, planarReceivers: undefined, coarsePlanarReceivers: undefined, pointShadow: undefined });
            updateLocalReceivers(next);
            updatePointShadow(next, lights);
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
                localProbeCorrection: modelCorrectionState(next),
                geometryGuidance: next.geometryGuide && preparedGuide.status?.status === 'ready'
                    ? { ...preparedGuide.status, backend: next.geometryGuide.backend, backendReason: next.geometryGuide.backendReason }
                    : preparedGuide.client ? state.geometryGuidance : preparedGuide.status,
                phase: 'ready',
                activationMs: performance.now() - activationStarted,
                totalMs: performance.now() - started,
            });
            if (!confirmEditorInput && PREVIEW && source !== 'asset') {
                const sceneUuid = volume.node.scene?.uuid;
                if (!sceneUuid || !current()) return;
                try {
                    const target = { sceneUuid, nodeUuid: volume.node.uuid, componentUuid: volume.uuid };
                    const reference = await saveProbeModelsInCreator(target, ordered, current);
                    if (current()) {
                        if (reference) change({ editorAsset: reference, modelNotice: undefined });
                        else change({ editorSaveError: 'Creator could not save the model. The trained model is active only in preview.' });
                    }
                } catch (error) {
                    if (current()) change({ editorSaveError: String(error) });
                }
            }
        } finally {
            initializing = false;
            if (!installed) {
                preparedGuide.client?.destroy();
                destroyModels(models);
            }
        }
    }

    function cancelEditorTraining (): void {
        if (!editorTraining) return;
        ++generation;
        preparing = editorTraining = false;
        cancelTraining?.();
        change({ phase: active ? 'ready' : 'idle', progress: active ? 1 : 0 });
    }

    async function refreshEditorTraining (isCurrent: () => boolean, confirmCurrent = isCurrent, force = false): Promise<void> {
        if (!scenePreview || JSB || disposed || (!active && !force) || (preparing && !editorTraining) || !isCurrent()) return;
        cancelEditorTraining();
        const id = ++generation;
        const started = performance.now();
        const asset = volume.modelAsset;
        const assetJSON = asset?.json;
        const current = (): boolean => !disposed && generation === id
            && volume.modelAsset === asset && asset?.json === assetJSON && isCurrent();
        discovered = volume.node.scene?.getComponentsInChildren(Light) ?? [];
        requestedKinds = new Set(sources().map(lightKind));
        const kinds = (['omni', 'spot', 'directional'] as const).filter((kind) => requestedKinds.has(kind));
        if (!kinds.length) {
            if (force) change({ phase: active ? 'ready' : 'error', error: 'Select at least one supported light to train a probe model.' });
            return;
        }
        preparing = editorTraining = true;
        change({
            phase: 'worker-queue',
            progress: 0,
            captureMs: 0,
            keyMs: 0,
            workerMs: 0,
            activationMs: 0,
            totalMs: 0,
            captureDiagnostics: undefined,
            error: undefined,
            cacheNotice: undefined,
        });
        try {
            const placement = volume.getProbePlacement();
            const recipes = volume.getTrainingRecipes();
            const previousModels = active?.models;
            const loaded = await queueTraining(async () => {
                if (!current()) return null;
                const scene = await measureCapture(current);
                if (!current()) return null;
                let keys = new Map<ProbeLightKind, string>();
                try {
                    keys = await measureSourceKeys(scene.snapshot, placement, kinds, recipes, current);
                } catch (error) {
                    if (current()) change({ cacheNotice: String(error) });
                }
                if (!current()) return null;
                // A gesture can return the geometry to its original state before the capture starts.
                if (!force && kinds.every((kind) => keys.has(kind) && previousModels?.get(kind)?.model.sourceKey === keys.get(kind))) return null;
                return loadTrainedModels(placement, kinds, recipes, false, current, { scene, keys });
            });
            if (loaded && current()) await activate(loaded, current, started, confirmCurrent);
        } catch (error) {
            if (current()) change({ error: error instanceof Error ? error.message : String(error) });
        } finally {
            if (id === generation) {
                preparing = editorTraining = false;
                if (state.phase !== 'ready') {
                    change({ phase: active ? 'ready' : 'error', progress: active ? 1 : state.progress, totalMs: performance.now() - started });
                }
                if (current()) onScenePreviewUpdated?.();
            }
        }
    }

    async function start (force = false): Promise<void> {
        if (disposed || (scenePreview && (force || !volume.modelAsset))) return;
        cancelEditorTraining();
        const id = ++generation;
        cancelDebounce?.();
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
            const automatic = !scenePreview && !force && PREVIEW && !JSB
                && !!volume.modelAsset && volume.autoRetrainOnEdit && isLocalCreatorPreview();
            if (automatic) {
                // Superseded edits settle their waiters without starting a capture or Worker.
                await new Promise<void>((resolve) => {
                    const settle = (): void => {
                        clearTimeout(timer);
                        if (cancelDebounce === settle) cancelDebounce = null;
                        resolve();
                    };
                    const timer = setTimeout(settle, autoRetrainDelayMs);
                    cancelDebounce = settle;
                });
                if (disposed || generation !== id) return;
                if (!volume.modelAsset && !volume.autoTrain) {
                    change({ phase: 'idle' });
                    return;
                }
            }
            await prepare(id, kinds, force, automatic && volume.autoRetrainOnEdit);
        } catch (error) {
            if (!disposed && id === generation) {
                change({ phase: 'error', error: error instanceof Error ? error.message : String(error) });
            }
        } finally {
            if (id === generation) preparing = false;
        }
    }

    async function refineLightPath (poses: ProbeLightTrainingPath): Promise<boolean> {
        if (disposed || JSB || packagedTrainingWorker || scenePreview || preparing || !poses.size) return false;
        const scene = volume.node.scene;
        discovered = scene?.getComponentsInChildren(Light) ?? [];
        requestedKinds = new Set(sources().map(lightKind));
        if (!Array.from(poses.keys()).some((kind) => requestedKinds.has(kind))) return false;
        const kinds = (['omni', 'spot', 'directional'] as const).filter((kind) => requestedKinds.has(kind));
        const id = ++generation;
        const started = performance.now();
        const asset = volume.modelAsset;
        const current = (): boolean => !disposed && generation === id && volume.modelAsset === asset;
        preparing = true;
        change({
            phase: 'worker-queue',
            progress: 0,
            cacheReadMs: 0,
            workerMs: 0,
            captureMs: 0,
            keyMs: 0,
            activationMs: 0,
            totalMs: 0,
            cacheNotice: undefined,
            error: undefined,
            refinement: undefined,
        });
        try {
            const placement = volume.getProbePlacement();
            const recipes = volume.getTrainingRecipes();
            const loaded = await queueTraining(() => (current()
                ? loadTrainedModels(placement, kinds, recipes, true, current, undefined, poses) : Promise.resolve(null)));
            if (!loaded || !current()) return false;
            await activate(loaded, current, started);
            return generation === id && !disposed && state.phase === 'ready';
        } catch (error) {
            if (current()) change({ error: error instanceof Error ? error.message : String(error) });
            return false;
        } finally {
            if (generation === id) {
                preparing = false;
                if (state.phase !== 'ready') change({ phase: active ? 'ready' : 'error', totalMs: performance.now() - started });
            }
        }
    }

    return {
        get state (): Readonly<NeuralProbeRuntimeState> { return state; },
        getSourceLights: sources,
        getContributingLights (): readonly Light[] {
            if (!active) return [];
            return Array.from(active.samples).filter(([, sample]) => sample.current && sample.predicted).map(([light]) => light);
        },
        start,
        refineLightPath,
        refreshEditorTraining,
        cancelEditorTraining,
        refreshLocalProbeCorrection (): void {
            if (!active || disposed) return;
            configureLocalProbeCorrection(active);
            publishField(active);
        },
        refreshSurfaceCache,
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
            cancelDebounce?.();
            cancelTraining?.();
            for (const guide of pendingGuides) guide.destroy();
            pendingGuides.clear();
            destroyField(active);
            active = null;
        },
    };
}
