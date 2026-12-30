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

import { JSB, MINIGAME, PREVIEW, RUNTIME_BASED, ENABLE_PROBE_TRAINER, PROBE_INFERENCE_ONLY, USE_POINT_LIGHT_SHADOW } from 'internal:constants';
import type { ProbeSolver } from '../runtime/probe-solver';
import type { Light } from '../../../3d/lights/light-component';
import { PointLight } from '../../../3d/lights/point-light-component';
import { Vec3, warn } from '../../../core';
import type { NeuralProbeVolume } from '../neural-probe-volume';
import { createPointShadowField, capturePointShadowScene } from '../../../rendering/shadow/point/point-shadow-field';
import type { GeometryPointShadowField } from '../../../rendering/shadow/point/point-shadow-field';
import type { NeuralSceneCapture } from '../neural-scene';
import type { LightProbesData } from '../light-probe';
import { isLocalCreatorPreview, saveProbeModelsInCreator } from './creator-preview';
import type { ProbeModelEditorReference } from './creator-preview';
import { createCPUProbeInference } from './cpu-inference';
import { createDynamicProbeBounce } from './dynamic-bounce';
import type { DynamicProbeBounce, DynamicProbeBounceStats } from './dynamic-bounce';
import { prepareReceiverVisibility } from '../receivers/receiver-visibility';
import { copyProbeSceneSnapshot, ProbeGeometryGuideClient } from '../solvers/geometry-guide-client';
import { ProbePoseTimeout } from '../solvers/geometry-worker-client';
import type { ProbeGeometryStatistics } from '../solvers/geometry-guide-client';
import { createProbeInference, probeInferenceBatchSize } from './inference';
import type { ProbeInference } from './inference';
import { equalPoses, equalValues, isEmittingProbeLight, lightKind, ProbeLightBatch, ProbeLightSources, sampleLight } from '../runtime/light-sources';
import type { ProbeLight, ProbeLightSample } from '../runtime/light-sources';
import { accumulateProbeLighting, NeuralProbeSurfaceQuality, nominalProbeSpacing, ProbeLocalReceivers } from '../receivers/local-receivers';
import type { LocalReceiverLight } from '../receivers/local-receivers';
import { localTransportFormat } from './local-transport';
import { deserializeProbeModels, readTrainingSourceKeys } from './model-asset';
import { probeModelContents } from './model-file';
import { ProbeBounceBlend, ProbeBounceStage } from '../runtime/probe-bounce-stage';
import type { RuntimeProbeVisibility } from '../../visibility/probe-visibility';
import { openProbeWorker, supportsGeometryProbeWorker, usesPackagedGeometryWorker } from '../runtime/probe-worker';
import { createProbeTrainer } from './trainer';
import type {
    ProbeLightKind, ProbeLightTrainingPath, ProbeModel, ProbePlacement, ProbePoint, ProbeSceneSnapshot,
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
    /** Light kinds currently solved from geometry on the bound probe layout. */
    geometryOnlyKinds?: readonly ProbeLightKind[];
    editorAsset?: ProbeModelEditorReference;
    editorSaveError?: string;
    modelNotice?: string;
    verification?: { values: number; maxError: number };
    inference?: {
        position: ProbePoint;
        kind: ProbeLightKind;
        lights: number;
        milliseconds: number;
        backend: ProbeInference['backend'] | ProbeGeometryGuideClient['backend'];
    };
    dynamicIndirect?: Readonly<DynamicProbeBounceStats>;
    geometryGuidance?: ({ status: 'ready' } & ProbeGeometryStatistics) | { status: 'fallback'; reason: string };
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

export interface NeuralProbeController extends ProbeSolver {
    exposureScale(light: ProbeLight): number;
    readonly state: Readonly<NeuralProbeRuntimeState>;
    getSourceLights(): readonly Light[];
    getContributingLights(): readonly Light[];
    start(force?: boolean): Promise<void>;
    refineLightPath(poses: ProbeLightTrainingPath): Promise<boolean>;
    refreshEditorTraining(isCurrent: () => boolean, confirmCurrent?: () => boolean, force?: boolean): Promise<void>;
    cancelEditorTraining(): void;
}

type LightPose = Pick<ProbeLightSample, 'input' | 'range' | 'aperture'>;

interface LightSample {
    current: ReturnType<typeof sampleLight>;
    predicted?: LightPose & { radiance: Float32Array; partial?: 'current' | 'catch-up' };
    blend?: ProbeBounceBlend;
    epoch: number;
}

interface ProbeEvaluation extends LightPose {
    light: ProbeLight;
    sample: LightSample;
    epoch: number;
}

interface ActiveModel {
    model: ProbeModel;
    inference?: ProbeInference;
    pending?: ProbeEvaluation[];
    refinement?: { request: ProbeEvaluation; stage: ProbeBounceStage };
    failed: boolean;
}

export interface LoadedProbeModels {
    ordered: readonly ProbeModel[];
    cacheWrites?: Map<ProbeModel, string>;
    source: ProbeModelSource;
}

interface ActiveField {
    lightBatch: ProbeLightBatch;
    lightScale: (light: ProbeLight) => number;
    data: LightProbesData | null;
    models: Map<ProbeLightKind, ActiveModel>;
    samples: Map<ProbeLight, LightSample>;
    coefficients: Float32Array;
    positions: readonly ProbePoint[];
    geometryGuide?: ProbeGeometryGuideClient;
    receiverSnapshot?: ProbeSceneSnapshot;
    localReceivers?: ProbeLocalReceivers;
    planarReceivers?: ProbeLocalReceivers;
    coarsePlanarReceivers?: ProbeLocalReceivers;
    /** Last light-list state sent to all three solvers. Undefined until synchronized. */
    receiverLightsEnabled?: boolean;
    pointShadow?: GeometryPointShadowField;
    hasBaseLight: boolean;
    dynamic?: {
        bounce: DynamicProbeBounce;
        combined: Float32Array;
        nextUpdate: number;
    };
    dirty: boolean;
}

const autoRetrainDelayMs = 750;
const dynamicUpdateIntervalMs = 1000 / 30;
const staleModelNotice = 'The scene or materials used for training have changed. Retrain and save the model.';
function calculateCoefficients (field: ActiveField): Float32Array | null {
    const { coefficients } = field;
    coefficients.fill(0);
    let hasLight = false;
    for (const { current, predicted, blend } of field.samples.values()) {
        if (!current || !predicted) continue;
        hasLight = true;
        accumulateProbeLighting(coefficients, blend?.values ?? predicted.radiance, current.tint);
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

function destroyModels (models: Map<ProbeLightKind, ActiveModel> | undefined): void {
    if (!models) return;
    for (const item of models.values()) {
        item.refinement?.stage.abort();
        item.inference?.destroy();
    }
}

function destroyField (field: ActiveField | null): void {
    if (!JSB && !PROBE_INFERENCE_ONLY && field) destroyLocalReceivers(field);
    field?.geometryGuide?.destroy();
    destroyModels(field?.models);
}

// Boxes and the two plane resolutions share the same lifetime and light list.
const receiverKinds = [
    ['localReceivers', false, 'setRuntimeLocalReceivers'],
    ['planarReceivers', true, 'setRuntimePlanarReceivers'],
    ['coarsePlanarReceivers', 'coarse', 'setRuntimeCoarsePlaneReceivers'],
] as const;

function destroyLocalReceivers (field: ActiveField): void {
    for (const [key, , bind] of receiverKinds) {
        const solver = field[key];
        if (!solver) continue;
        solver.dispose();
        field[key] = undefined;
        field.data?.[bind](null);
    }
    if (field.pointShadow) {
        field.pointShadow.dispose();
        field.pointShadow = undefined;
    }
}

export function createNeuralProbeController (volume: NeuralProbeVolume, onScenePreviewUpdated?: () => void): NeuralProbeController {
    // JSB consumes pre-trained assets even when a preserved TypeScript build omits the feature flags.
    const modelOnly = JSB || PROBE_INFERENCE_ONLY;
    const scenePreview = !!onScenePreviewUpdated;
    const idle: NeuralProbeRuntimeState = {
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
    let state = idle;
    let active: ActiveField | null = null;
    // Track requests (including failed loads) independently from the last usable field.
    // Scene View owns its own binding transaction when a trained model is saved.
    let requestedFile = scenePreview ? null : volume.modelFile;
    let requestedContents = probeModelContents(requestedFile);
    const bindingCurrent = (): boolean => scenePreview
        || (volume.modelFile === requestedFile && probeModelContents(requestedFile) === requestedContents);
    const lightSources = new ProbeLightSources();
    let requestedKinds = new Set<ProbeLightKind>();
    let preparing = false;
    // Track the requested mode separately. A failed geometry Worker must not restart every frame.
    let requestedGuide = false;
    let editorTraining = false;
    let cancelDebounce: (() => void) | null = null;
    let generation = 0;
    let disposed = false;
    const pendingGuides = new Set<ProbeGeometryGuideClient>();
    let surfaceCacheRevision = 0;
    let pendingSurfaceCacheGuide: ProbeGeometryGuideClient | undefined;

    const change = (patch: Partial<NeuralProbeRuntimeState>): void => { state = { ...state, ...patch }; };

    // Select the trainer outside async state machines. A guard inside a transpiled
    // async function can leave unreachable Worker messages and sample caches bundled.
    const trainer = ENABLE_PROBE_TRAINER && !JSB
        ? createProbeTrainer(volume, scenePreview, change, () => state, () => active?.models) : null;

    function publishField (field: ActiveField): void {
        if (!field.data || !field.dirty) return;
        // A newly enabled lamp can lower the gain of existing ones before
        // its own first result arrives. Publish the new combination together.
        if (field.lightBatch.exposure && field.hasBaseLight) {
            for (const [light, sample] of field.samples) {
                if (sample.current && !sample.predicted && !field.models.get(lightKind(light))?.failed) return;
            }
        }
        // An asynchronous inference may finish between ticks, after a lamp was switched off.
        if (field.dynamic?.nextUpdate === 0) updateDynamicField(field, sources());
        field.dirty = false;
        field.data.setRuntimeCoefficients(calculateCoefficients(field));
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
        const indices = bounce.update(root, lights, volume.indirectIntensity, field.lightScale, volume.matchSceneExposure);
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
        return lightSources.collect(volume.node.scene, volume.lights, volume.light);
    }

    function syncSamples (field: ActiveField, lights: ProbeLight[]): void {
        field.lightBatch.sync(lights);
        const remaining = new Set(field.samples.keys());
        let membershipChanged = false;
        for (let i = 0; i < lights.length; ++i) {
            const light = lights[i];
            remaining.delete(light);
            const next = field.lightBatch.sample(light, i);
            const existing = field.samples.get(light);
            if (!existing) {
                if (next) {
                    field.samples.set(light, { current: next, epoch: 0 });
                    membershipChanged = true;
                }
                continue;
            }
            if (!next) {
                if (existing.current) {
                    membershipChanged = true;
                    existing.current = null;
                    existing.blend = undefined;
                    ++existing.epoch;
                    field.dirty = true;
                }
                continue;
            }
            if (!existing.current && existing.predicted && !equalPoses(existing.predicted, next)) {
                existing.predicted = undefined;
            }
            const previous = existing.current;
            if (!previous) membershipChanged = true;
            if (!previous || !equalValues(previous.tint, next.tint)) {
                field.dirty = true;
                field.receiverLightsEnabled = undefined;
            } else if (field.receiverLightsEnabled && !equalPoses(previous, next)) {
                field.receiverLightsEnabled = undefined;
            }
            existing.current = next;
        }
        // Invalidate stale bounces on switches, while leaving ordinary movement
        // and dimmer animation on the existing dynamic update budget.
        if (membershipChanged || remaining.size) {
            field.receiverLightsEnabled = undefined;
            if (field.dynamic) field.dynamic.nextUpdate = 0;
        }
        for (const light of remaining) {
            field.samples.delete(light);
            field.dirty = true;
        }
    }

    function matchesPose (field: ActiveField, request: ProbeEvaluation): boolean {
        const { sample, light, epoch } = request;
        return field.samples.get(light) === sample && sample.epoch === epoch && !!sample.current
            && equalPoses(sample.current, request);
    }

    function inferenceFor (item: ActiveModel): ProbeInference {
        // Geometry only needs the asset's probe layout. Create the evaluator for
        // model lighting, explicit validation, or a failed geometry solve.
        return item.inference ??= scenePreview ? createCPUProbeInference(item.model) : createProbeInference(item.model);
    }

    function evaluateGroup (
        field: ActiveField,
        kind: ProbeLightKind,
        item: ActiveModel,
        group: ProbeEvaluation[],
        fieldCurrent: () => boolean,
        report: (firstBounce: boolean) => void,
    ): Promise<Float32Array[]> {
        const guide = field.geometryGuide;
        if (modelOnly || !guide) {
            const localTransport = item.model.format === localTransportFormat;
            const ranges = localTransport ? group.map(({ range }) => range) : undefined;
            const apertures = localTransport && kind === 'spot' ? group.map(({ aperture }) => aperture) : undefined;
            return inferenceFor(item).run(group.map(({ input }) => input), undefined, ranges, apertures);
        }

        return evaluateGuide(guide, field, kind, item, group, fieldCurrent, report);
    }

    async function evaluateGuide (
        guide: ProbeGeometryGuideClient,
        field: ActiveField,
        kind: ProbeLightKind,
        item: ActiveModel,
        group: ProbeEvaluation[],
        fieldCurrent: () => boolean,
        report: (firstBounce: boolean) => void,
    ): Promise<Float32Array[]> {
        const pending = item.pending;
        const current = (): boolean => item.pending === pending && fieldCurrent();
        const poses = group.map(({ input, range, aperture }) => ({ input, kind, range, aperture }));
        try {
            // Activation and multi-lamp batches keep one complete result. During motion the
            // packaged Worker can instead refine one moving lamp per model kind after drawing.
            let values: Float32Array[];
            if (usesPackagedGeometryWorker && guide.supportsDeferredBounces && field.data && item.pending?.length === 1) {
                const request = group[0];
                const { sample, light, epoch, range, input, aperture } = request;
                const stage = new ProbeBounceStage();
                const publishFirst = async (radiance: Float32Array): Promise<boolean> => {
                    if (!current() || field.geometryGuide !== guide) return false;
                    syncSamples(field, sources());
                    if (field.samples.get(light) !== sample || !sample.current || sample.epoch !== epoch) return false;
                    const matched = matchesPose(field, request);
                    const last = sample.predicted;
                    if (!matched && last && equalPoses(last, sample.current)) return false;
                    // Accept a completed first bounce even on a slow device. A moving lamp can
                    // otherwise invalidate every result before a single one reaches the screen.
                    if (last) {
                        sample.blend ??= new ProbeBounceBlend();
                        sample.blend.accept(last, request, last.radiance, radiance, true);
                    }
                    // Keep the same preview budget throughout a backlog. A completed
                    // solve clears this flag, restoring the full budget for the next move.
                    const partial = !matched || last?.partial === 'catch-up' ? 'catch-up' : 'current';
                    sample.predicted = { input, range, aperture, radiance, partial };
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
                // High quality retains its full cone sequence unless the previous first
                // bounce arrived after the lamp moved again. Only the preview may use
                // the balanced budget; a stationary lamp always gets the full solve.
                const fullPreview = volume.surfaceLightingQuality === NeuralProbeSurfaceQuality.High && sample.predicted?.partial !== 'catch-up';
                const previewSpotRays = fullPreview ? undefined : 48;
                const result = await guide.evaluateProgressively(poses[0], field.coefficients.length, publishFirst, stage, previewSpotRays);
                if (!result || !current() || field.geometryGuide !== guide) return [];
                syncSamples(field, sources());
                if (item.refinement && !matchesPose(field, request)) return [];
                values = [result];
            } else {
                values = await guide.evaluate(poses, field.coefficients.length);
            }
            return field.geometryGuide === guide ? values : [];
        } catch (error) {
            if (!current() || field.geometryGuide !== guide) return [];
            if (error instanceof ProbePoseTimeout && field.data) {
                // Keep the published samples. The next update retries the latest lamp pose.
                warn(error.message);
                return [];
            }
            field.geometryGuide = undefined;
            field.receiverSnapshot = undefined;
            destroyLocalReceivers(field);
            guide.destroy();
            const reason = String(error);
            change({
                geometryGuidance: { status: 'fallback', reason },
                geometryOnlyKinds: undefined,
                inference: undefined,
                localReceivers: undefined,
                planarReceivers: undefined,
                coarsePlanarReceivers: undefined,
                pointShadow: undefined,
            });
            warn(`Geometry-guided indirect lighting reverted to the trained probe model. ${reason}`);

            // The guide was shared by all lights. Discard its history and pending
            // replies, including stationary lamps whose poses would still match.
            for (const model of field.models.values()) {
                model.refinement?.stage.abort();
                model.refinement = undefined;
                model.pending = undefined;
            }
            field.samples.clear();
            field.dirty = true;
            // Re-sample against the model domain before evaluating. Dense models
            // reject out-of-bounds lights, local transport still uses range and aperture.
            syncSamples(field, sources());
            await Promise.all(Array.from(field.models, ([key, model]) => infer(field, key, model, fieldCurrent)));
            if (fieldCurrent()) publishField(field);
            return [];
        }
    }

    async function infer (field: ActiveField, kind: ProbeLightKind, item: ActiveModel, current: () => boolean): Promise<void> {
        if (item.pending) {
            if (!item.refinement || matchesPose(field, item.refinement.request)) return;
            item.refinement.stage.abort();
            item.refinement = undefined;
            item.pending = undefined;
        }
        if (item.failed) return;
        const batch: ProbeEvaluation[] = [];
        for (const [light, sample] of field.samples) {
            const { current, predicted } = sample;
            if (current && lightKind(light) === kind
                && (!predicted || predicted.partial || !equalPoses(predicted, current))) {
                const { input, range, aperture } = current;
                batch.push({ light, sample, input, range, aperture, epoch: sample.epoch });
            }
        }
        if (!batch.length) return;
        item.pending = batch;
        const isCurrent = (): boolean => item.pending === batch && current();
        const started = performance.now();
        const report = (firstBounce: boolean): void => {
            const [x, y, z] = batch[0].input;
            const milliseconds = performance.now() - started;
            const backend = field.geometryGuide?.backend ?? inferenceFor(item).backend;
            change({
                inference: { position: [x, y, z], kind, lights: batch.length, milliseconds, backend },
                ...(firstBounce && { firstBounceMs: milliseconds, firstBouncePublications: (state.firstBouncePublications ?? 0) + 1 }),
            });
        };
        try {
            for (let i = 0; i < batch.length; i += probeInferenceBatchSize) {
                const group = batch.slice(i, i + probeInferenceBatchSize);
                const synchronous = !field.geometryGuide && inferenceFor(item).runSync;
                const values = synchronous
                    ? synchronous(
                        group.map(({ input }) => input),
                        group.map(({ range }) => range),
                        kind === 'spot' ? group.map(({ aperture }) => aperture) : undefined,
                    )
                    // eslint-disable-next-line no-await-in-loop -- Reuse inference resources across batches.
                    : await evaluateGroup(field, kind, item, group, current, report);
                if (!isCurrent() || !values.length) return;
                // The lamp can be disabled or leave the domain while results are in flight.
                if (!synchronous) syncSamples(field, sources());
                for (const [index, { light, sample, input, range, aperture, epoch }] of group.entries()) {
                    if (field.samples.get(light) !== sample || !sample.current || sample.epoch !== epoch) continue;
                    const radiance = values[index];
                    if (!radiance.every(Number.isFinite)) throw new Error('Neural probe inference produced non-finite coefficients.');
                    const last = sample.predicted;
                    if (field.geometryGuide && last?.partial && equalPoses(last, group[index])) {
                        sample.blend ??= new ProbeBounceBlend();
                        sample.blend.accept(last, last, last.radiance, radiance, false);
                    } else if (last && kind !== 'directional') {
                        sample.blend ??= new ProbeBounceBlend();
                        sample.blend.acceptMotion(last, group[index], last.radiance, radiance);
                    } else sample.blend = undefined;
                    sample.predicted = { input, range, aperture, radiance };
                    field.dirty = true;
                }
                publishField(field);
            }
            report(false);
        } catch (error) {
            // A geometry failure invalidates its batch before retrying all models.
            // If that retry also fails, the new field must never be installed.
            if (!field.data && current()) throw error;
            if (isCurrent()) {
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
                const previous = item.refinement?.request;
                item.refinement = undefined;
                item.pending = undefined;
                // The worker can finish between two ticks, with several poses already
                // superseded. Fill its free slot immediately, using only the latest pose.
                if (previous && field.geometryGuide && current() && !matchesPose(field, previous)) {
                    infer(field, kind, item, current).catch(warn);
                }
            }
        }
    }

    function tick (field: ActiveField, lights: ProbeLight[], current = (): boolean => !disposed && active === field): Promise<void>[] {
        syncSamples(field, lights);
        for (const sample of field.samples.values()) {
            if (sample.predicted && sample.blend?.advance(sample.predicted.radiance)) field.dirty = true;
        }
        updateDynamicField(field, lights);
        publishField(field);
        const requests = Array.from(field.models, ([kind, item]) => infer(field, kind, item, current));
        updateLocalReceivers(field);
        updatePointShadow(field, lights);
        return requests;
    }

    function updatePointShadow (field: ActiveField, lights: ProbeLight[]): void {
        if (!USE_POINT_LIGHT_SHADOW || modelOnly || !field.geometryGuide) return;
        // Old serialized volumes can still drive one light. New lights own their own lifetime.
        const light = volume.geometryPointShadows
            ? lights.find((candidate): candidate is PointLight => candidate instanceof PointLight
                && candidate.visibility !== 0 && isEmittingProbeLight(candidate)) : undefined;
        if (light && !light.shadowEnabled && !field.pointShadow) {
            const scene = volume.node.scene;
            const root = volume.sourceRoot ?? scene;
            field.pointShadow = createPointShadowField(scene, async () => {
                const { snapshot } = await capturePointShadowScene(root, volume.getLightDomain(), () => disposed || active !== field);
                return snapshot;
            }, volume.getWorldBounds(), volume.workerScriptPath, (result) => {
                if (disposed || active !== field) return;
                change({ pointShadow: result ? { position: [...result.position] as ProbePoint, milliseconds: result.milliseconds } : undefined });
                onScenePreviewUpdated?.();
            });
        }
        field.pointShadow?.setLight(light && !light.shadowEnabled ? light : null);
    }

    function updateLocalReceivers (field: ActiveField): void {
        if (modelOnly) return;
        if (!field.localReceivers && !field.planarReceivers && !field.coarsePlanarReceivers) return;
        field.planarReceivers?.setPlanarQuality(volume.surfaceLightingQuality);
        // Local paths model static geometry. Use the combined field while movable bounce is enabled.
        const enabled = !volume.dynamicIndirectLighting;
        if (field.receiverLightsEnabled === enabled) return;
        field.receiverLightsEnabled = enabled;
        const poses: LocalReceiverLight[] = [];
        if (enabled) {
            for (const [light, { current }] of field.samples) {
                if (current) {
                    const { input, range, aperture, tint } = current;
                    poses.push({ id: light.uuid, input, kind: lightKind(light), range, aperture, tint });
                }
            }
        }
        for (const [key] of receiverKinds) field[key]?.setLights(poses);
    }

    function loadModels (
        placement: ProbePlacement,
        kinds: ProbeLightKind[],
        force: boolean,
        automatic: boolean,
        current: () => boolean,
    ): Promise<LoadedProbeModels | null> {
        if (!force && volume.modelFile) {
            change({ phase: 'asset' });
            const asset = volume.modelFile;
            const savedKeys = ENABLE_PROBE_TRAINER && automatic ? readTrainingSourceKeys(probeModelContents(asset)) : null;
            return trainer && savedKeys
                ? checkForRetraining(trainer, asset, placement, kinds, savedKeys, current)
                : readAsset(asset, placement, kinds, current, !scenePreview && PREVIEW && !JSB ? verifyPreviewAsset : null);
        }
        if (scenePreview) return Promise.resolve(null);
        if (JSB) throw new Error('Native neural probes require a model trained in Creator.');
        if (!trainer) throw new Error('Bind a trained model asset or enable neural-probe-training.');
        return trainer.loadTrainedModels(placement, kinds, volume.getTrainingRecipes(), force, current);
    }

    async function checkForRetraining (
        training: ReturnType<typeof createProbeTrainer>,
        asset: NonNullable<NeuralProbeVolume['modelFile']>,
        placement: ProbePlacement,
        kinds: ProbeLightKind[],
        savedKeys: Map<ProbeLightKind, string>,
        current: () => boolean,
    ): Promise<LoadedProbeModels | null> {
        const recipes = volume.getTrainingRecipes();
        let captured: { scene: NeuralSceneCapture; keys: Map<ProbeLightKind, string> } | undefined;
        try {
            const capturedScene = await training.measureCapture(current);
            if (!current() || volume.modelFile !== asset) return null;
            const allKinds = Array.from(new Set([...kinds, ...Array.from(savedKeys.keys())]));
            const keys = await training.measureSourceKeys(capturedScene.snapshot, placement, allKinds, recipes, current);
            if (!current() || volume.modelFile !== asset) return null;
            captured = { scene: capturedScene, keys };
        } catch (error) {
            if (!current() || volume.modelFile !== asset) return null;
            change({ modelNotice: `Creator could not verify the saved model against the scene. ${String(error)}` });
        }
        if (captured) {
            const { keys } = captured;
            if (Array.from(savedKeys).some(([kind, key]) => keys.get(kind) !== key)) {
                if (!active || !Array.from(active.models).every(([kind, { model }]) => model.sourceKey && keys.get(kind) === model.sourceKey)) {
                    discardAsset(staleModelNotice);
                }
                return training.loadTrainedModels(placement, kinds, recipes, false, current, captured);
            }
        }
        return readAsset(asset, placement, kinds, current, null);
    }

    async function verifyPreviewAsset (
        asset: NonNullable<NeuralProbeVolume['modelFile']>,
        models: Map<ProbeLightKind, ProbeModel>,
        current: () => boolean,
    ): Promise<boolean> {
        try {
            change({ phase: 'asset-check' });
            const freshness = await volume.checkTrainingSources(models);
            if (!current() || volume.modelFile !== asset) return false;
            if (freshness === 'stale') {
                // A file from another scene can be stale even while the old field is still valid.
                if (active) {
                    const previous = new Map(Array.from(active.models, ([kind, item]) => [kind, item.model] as const));
                    const keep = await volume.checkTrainingSources(previous).catch(() => 'unverified');
                    if (!current()) return false;
                    if (keep === 'current') {
                        change({ phase: 'stale', modelNotice: staleModelNotice });
                        return false;
                    }
                }
                discardAsset(staleModelNotice);
                return false;
            }
            if (freshness === 'unverified') {
                change({ modelNotice: 'This model has no training fingerprint. Retrain and save to enable freshness checks.' });
            }
        } catch (error) {
            if (!current() || volume.modelFile !== asset) return false;
            change({ modelNotice: `Creator could not verify the saved model against the scene. ${String(error)}` });
        }
        return true;
    }

    async function readAsset (
        asset: NonNullable<NeuralProbeVolume['modelFile']>,
        placement: ProbePlacement,
        kinds: ProbeLightKind[],
        current: () => boolean,
        verifyAsset: typeof verifyPreviewAsset | null,
    ): Promise<LoadedProbeModels | null> {
        let models: Map<ProbeLightKind, ProbeModel>;
        try {
            models = deserializeProbeModels(probeModelContents(asset), placement, volume.getLightDomain(), volume.maximumBounces);
        } catch (error) {
            if (PREVIEW && !JSB && !active) {
                discardAsset('The saved model does not match this probe volume. Retrain and save the model.');
                change({ error: String(error) });
                return null;
            }
            throw error;
        }
        if (verifyAsset && !await verifyAsset(asset, models, current)) return null;
        const missingLightKinds = kinds.filter((kind) => !models.has(kind));
        const ordered = kinds.filter((kind) => models.has(kind)).map((kind) => models.get(kind)!);
        change({ missingLightKinds });
        const missingNotice = 'The saved asset lacks a model for a configured light type. Retrain and save the model.';
        if (!ordered.length) {
            if (PREVIEW && !JSB && !active) {
                discardAsset(missingNotice);
                return null;
            }
            throw new Error(`The probe model asset has no model for the configured light kinds: ${missingLightKinds.join(', ')}.`);
        }
        if (PREVIEW && !JSB && missingLightKinds.length) change({ modelNotice: missingNotice });
        return { ordered, source: 'asset' };
    }

    function clearField (): void {
        volume.clearRuntimeProbeField();
        destroyField(active);
        active = null;
    }

    function discardAsset (notice: string): void {
        clearField();
        change({ phase: 'stale', modelNotice: notice, model: undefined, models: undefined, modelSource: undefined, dynamicIndirect: undefined });
    }

    async function prepare (id: number, kinds: ProbeLightKind[], force: boolean, automatic: boolean): Promise<void> {
        const started = performance.now();
        const current = (): boolean => !disposed && generation === id && bindingCurrent()
            && (!automatic || volume.autoRetrainOnEdit);
        const placement = volume.getProbePlacement();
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
        const needsWorkerSlot = trainer && (automatic || (!scenePreview && (force || !volume.modelFile)));
        if (needsWorkerSlot) change({ phase: 'worker-queue' });
        // Hold one slot across capture and training, so queued volumes retain no scene buffers.
        const load = (): Promise<LoadedProbeModels | null> => (current()
            ? loadModels(placement, kinds, force, automatic, current)
            : Promise.resolve(null));
        const loaded = await (needsWorkerSlot ? trainer.queueTraining(load) : load());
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
            const prepared = await client.prepare(snapshot, positions, receiverDistance, {
                surfaceCache,
                runtimePaths: 'main',
                maximumBounces: volume.maximumBounces,
            });
            if (!current()) {
                client.destroy();
                return {};
            }
            const worldPositions = positions.map(([x, y, z]) => new Vec3(x, y, z));
            const query = await prepareReceiverVisibility(worldPositions, prepared, client, volume.receiverVisibilityCacheAsset, current);
            if (!query || !current()) {
                client.destroy();
                return {};
            }
            const receiverVisibility = prepared.occluders ? 'triangles' : 'depth';
            return { client, visibility: query, receiverSnapshot, status: { status: 'ready', ...prepared.statistics, receiverVisibility } };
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
                    const paths = !planar ? 'box' : planar === 'coarse' ? 'coarse' : 'fine';
                    await client.prepareReceiverScene(copyProbeSceneSnapshot(snapshot), cache, volume.maximumBounces, paths);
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
        probeCount: number,
        onUpdated: (surfaces: number, milliseconds: number) => void,
    ): ProbeLocalReceivers {
        const { min, max } = volume.getWorldBounds();
        const guide = createLocalReceiverGuide(snapshot, planar, cached);
        const center = Vec3.lerp(new Vec3(), min, max, 0.5);
        const area = (Vec3.distance(min, max) * 0.02) ** 2;
        const spacing = nominalProbeSpacing(max.x - min.x, max.y - min.y, max.z - min.z, probeCount);
        return new ProbeLocalReceivers(guide, center, onUpdated, guide.dispose, planar, area, usesPackagedGeometryWorker, spacing);
    }

    async function refreshSurfaceCache (): Promise<boolean> {
        if (disposed || !volume.geometryGuidedIndirect) return false;
        const revision = ++surfaceCacheRevision;
        pendingSurfaceCacheGuide?.destroy();
        pendingSurfaceCacheGuide = undefined;
        const field = active;
        if (!field?.geometryGuide) {
            // Restart the bound-model initialization if its first capture was still running.
            if (!field && preparing && !editorTraining && volume.modelFile) await start();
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
        for (const [key, planar] of receiverKinds) {
            const receiver = field[key];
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

    // Resolve build switches outside async state machines so unused solver and preview code can be removed.
    const prepareGuide = modelOnly ? null : prepareGeometryGuide;
    const savePreview = PREVIEW ? saveInPreview : null;

    function installReceivers (next: ActiveField, preparedGuide: Awaited<ReturnType<typeof prepareGeometryGuide>>): void {
        if (modelOnly || !next.data) return;
        if (next.geometryGuide && preparedGuide.visibility) {
            next.data.setRuntimeMovableVisibility(preparedGuide.visibility);
        }
        if (next.geometryGuide && preparedGuide.receiverSnapshot) {
            const { receiverSnapshot, status } = preparedGuide;
            const cached = status?.status === 'ready' && !!status.surfaceCache;
            const reportReceiver = (key: typeof receiverKinds[number][0]) => (count: number, milliseconds: number): void => {
                if (disposed || active !== next) return;
                change({ [key]: key === 'localReceivers' ? { boxes: count, milliseconds } : { surfaces: count, milliseconds } });
                onScenePreviewUpdated?.();
            };
            for (const [key, planar, bind] of receiverKinds) {
                const solver = createLocalReceiverSolver(receiverSnapshot, planar, cached, next.positions.length, reportReceiver(key));
                next[key] = solver;
                next.data[bind](solver);
            }
        }
    }

    async function saveInPreview (ordered: readonly ProbeModel[], current: () => boolean): Promise<void> {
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
                if (!artifact.placement.positions.every((point, index) => equalValues(point, positions[index]))) {
                    throw new Error('Neural probe models must share the same probe positions.');
                }
                const item: ActiveModel = { model: artifact, failed: false };
                if (modelOnly || !volume.geometryGuidedIndirect) inferenceFor(item);
                models.set(artifact.lightKind ?? 'omni', item);
            }
            if (!scenePreview && volume.verifyInference) {
                let maxError = 0;
                let values = 0;
                for (const item of models.values()) {
                    const verified = { count: 0, maxError: 0 };
                    // eslint-disable-next-line no-await-in-loop -- Keep verification readbacks sequential.
                    await inferenceFor(item).run(item.model.validation.map(({ position }) => position), (actual) => {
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
            requestedGuide = !!prepareGuide && volume.geometryGuidedIndirect;
            if (requestedGuide && prepareGuide) {
                preparedGuide = await prepareGuide(positions, current);
                if (!current()) return;
            }
            const next: ActiveField = {
                data: null,
                lightBatch: new ProbeLightBatch(
                    volume,
                    () => volume.getProbePlacement(),
                    (light, scale) => {
                        const item = next.models.get(lightKind(light));
                        if (!item || item.failed) return null;
                        // Local transport evaluates the actual source-to-surface distance. Like
                        // geometry, it can illuminate the volume from outside the training box.
                        const useRange = !!next.geometryGuide || item.model.format === localTransportFormat;
                        return sampleLight(light, item.model.lightDomain, volume.indirectIntensity * scale, useRange, volume.matchSceneExposure);
                    },
                    model.geometry.diffuseReflectance ?? preparedGuide.receiverSnapshot?.diffuseReflectance,
                ),
                // During retraining both fields can be live. Each bounce must
                // use the same calibration as its own static probe samples.
                lightScale: (light): number => volume.getLightIndirectScale(light) * (next.lightBatch.exposure?.scale(light) ?? 1),
                models,
                samples: new Map(),
                coefficients: new Float32Array(model.layers[3]),
                positions,
                geometryGuide: preparedGuide.client,
                receiverSnapshot: volume.surfaceCacheAsset?.validate() ? preparedGuide.receiverSnapshot : undefined,
                hasBaseLight: false,
                dirty: true,
            };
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
                    bounce.update(root, lights, volume.indirectIntensity, next.lightScale, volume.matchSceneExposure);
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
            installReceivers(next, preparedGuide);
            destroyField(active);
            active = next;
            // Asset selection may change while the initial inference is pending.
            publishField(next);
            installed = true;
            change({ localReceivers: undefined, planarReceivers: undefined, coarsePlanarReceivers: undefined, pointShadow: undefined });
            updateLocalReceivers(next);
            updatePointShadow(next, lights);
            if (trainer && cacheWrites) {
                await trainer.persist(cacheWrites, current);
                if (!current()) return;
            }
            change({
                model,
                models: ordered,
                geometryOnlyKinds: next.geometryGuide ? Array.from(models.keys()) : undefined,
                modelSource: source,
                // Preserve a fallback reported during the first solve.
                geometryGuidance: preparedGuide.client && !next.geometryGuide ? state.geometryGuidance : preparedGuide.status,
                phase: 'ready',
                activationMs: performance.now() - activationStarted,
                totalMs: performance.now() - started,
            });
            if (!confirmEditorInput && savePreview && source !== 'asset') await savePreview(ordered, current);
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
        trainer?.cancel();
        change({ phase: active ? 'ready' : 'idle', progress: active ? 1 : 0 });
    }

    /** A mode change needs new visibility and receivers, but no training or asset write. */
    async function switchGuide (ordered: readonly ProbeModel[], source: ProbeModelSource): Promise<void> {
        const id = ++generation;
        const mode = volume.geometryGuidedIndirect;
        const current = (): boolean => !disposed && generation === id && bindingCurrent() && volume.geometryGuidedIndirect === mode;
        preparing = true;
        try {
            await activate({ ordered, source }, current, performance.now(), current);
        } catch (error) {
            if (current()) change({ error: String(error) });
        } finally {
            if (generation === id) {
                preparing = false;
                if (state.phase === 'activate') change({ phase: active ? 'ready' : 'error' });
            }
        }
    }

    async function refreshEditorTraining (isCurrent: () => boolean, confirmCurrent = isCurrent, force = false): Promise<void> {
        if (!trainer || !scenePreview || disposed || (!active && !force) || (preparing && !editorTraining) || !isCurrent()) return;
        cancelEditorTraining();
        const id = ++generation;
        const started = performance.now();
        const asset = volume.modelFile;
        const assetContents = probeModelContents(asset);
        const current = (): boolean => !disposed && generation === id
            && volume.modelFile === asset && probeModelContents(asset) === assetContents && isCurrent();
        lightSources.reset();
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
            const loaded = await trainer.queueTraining(async () => {
                if (!current()) return null;
                const scene = await trainer.measureCapture(current);
                if (!current()) return null;
                let keys = new Map<ProbeLightKind, string>();
                try {
                    keys = await trainer.measureSourceKeys(scene.snapshot, placement, kinds, recipes, current);
                } catch (error) {
                    if (current()) change({ cacheNotice: String(error) });
                }
                if (!current()) return null;
                // A gesture can return the geometry to its original state before the capture starts.
                if (!force && kinds.every((kind) => keys.has(kind) && previousModels?.get(kind)?.model.sourceKey === keys.get(kind))) return null;
                return trainer.loadTrainedModels(placement, kinds, recipes, false, current, { scene, keys });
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

    function cancelPendingGuides (): void {
        ++surfaceCacheRevision;
        pendingSurfaceCacheGuide = undefined;
        for (const guide of pendingGuides) guide.destroy();
        pendingGuides.clear();
    }

    async function start (force = false): Promise<void> {
        if (disposed || ((JSB || !ENABLE_PROBE_TRAINER) && force) || (scenePreview && (force || !volume.modelFile))) return;
        cancelEditorTraining();
        const id = ++generation;
        cancelDebounce?.();
        trainer?.cancel();
        const rebinding = !bindingCurrent();
        if (rebinding) {
            requestedFile = volume.modelFile;
            requestedContents = probeModelContents(requestedFile);
            cancelPendingGuides();
        }
        lightSources.reset();
        requestedKinds = new Set(sources().map(lightKind));
        if (rebinding && (!requestedFile || !requestedKinds.size)) {
            clearField();
            state = { ...idle, trainingRuns: state.trainingRuns };
        }
        if (!requestedKinds.size || (!force && !volume.modelFile && (!volume.autoTrain || !trainer))) {
            preparing = false;
            change({ phase: 'idle', error: undefined });
            return;
        }
        preparing = true;
        // Stable ordering keeps the primary model and panel diagnostics consistent.
        const kinds = (['omni', 'spot', 'directional'] as const).filter((kind) => requestedKinds.has(kind));
        try {
            const automatic = ENABLE_PROBE_TRAINER && !scenePreview && !force && PREVIEW && !JSB
                && !!volume.modelFile && volume.autoRetrainOnEdit && isLocalCreatorPreview();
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
                if (disposed || generation !== id || !bindingCurrent()) return;
            }
            await prepare(id, kinds, force, automatic && volume.autoRetrainOnEdit);
        } catch (error) {
            if (!disposed && id === generation && bindingCurrent()) {
                const message = error instanceof Error ? error.message : String(error);
                change({ phase: 'error', error: message });
                if (rebinding && active) {
                    const modelNotice = `Failed to replace the probe model. Keeping the last active lighting. ${message}`;
                    change({ modelNotice });
                    warn(modelNotice);
                }
            }
        } finally {
            if (id === generation) preparing = false;
        }
    }

    async function refineLightPath (poses: ProbeLightTrainingPath): Promise<boolean> {
        if (!trainer || disposed || MINIGAME || RUNTIME_BASED || scenePreview || preparing || !poses.size) return false;
        lightSources.reset();
        requestedKinds = new Set(sources().map(lightKind));
        if (!Array.from(poses.keys()).some((kind) => requestedKinds.has(kind))) return false;
        const kinds = (['omni', 'spot', 'directional'] as const).filter((kind) => requestedKinds.has(kind));
        const id = ++generation;
        const started = performance.now();
        const current = (): boolean => !disposed && generation === id && bindingCurrent();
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
            const loaded = await trainer.queueTraining(() => (current()
                ? trainer.loadTrainedModels(placement, kinds, recipes, true, current, undefined, poses) : Promise.resolve(null)));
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
        exposureScale (light): number { return active?.lightBatch.exposure?.scale(light) ?? 1; },
        get state (): Readonly<NeuralProbeRuntimeState> { return state; },
        getSourceLights: sources,
        getContributingLights (): readonly Light[] {
            if (!active) return [];
            return Array.from(active.samples).filter(([, sample]) => sample.current && sample.predicted).map(([light]) => light);
        },
        start,
        refineLightPath: ENABLE_PROBE_TRAINER && !JSB ? refineLightPath : (): Promise<boolean> => Promise.resolve(false),
        refreshEditorTraining: ENABLE_PROBE_TRAINER && !JSB && scenePreview ? refreshEditorTraining : (): Promise<void> => Promise.resolve(),
        cancelEditorTraining,
        refreshSurfaceCache: modelOnly ? (): Promise<boolean> => Promise.resolve(false) : refreshSurfaceCache,
        update (): void {
            if (disposed) return;
            if (!bindingCurrent()) {
                start().catch(warn);
                return;
            }
            const lights = sources();
            if (active) tick(active, lights);
            if (!preparing && lights.some((light) => !requestedKinds.has(lightKind(light)) && !active?.models.has(lightKind(light)))) {
                start().catch(warn);
            } else if (active && !preparing && state.phase === 'ready' && state.models && state.modelSource
                && !modelOnly && requestedGuide !== volume.geometryGuidedIndirect) {
                switchGuide(state.models, state.modelSource).catch(warn);
            }
        },
        dispose (): void {
            disposed = true;
            ++generation;
            cancelDebounce?.();
            trainer?.cancel();
            cancelPendingGuides();
            destroyField(active);
            active = null;
        },
    };
}
