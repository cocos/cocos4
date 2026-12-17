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

import { MINIGAME, PREVIEW } from 'internal:constants';
import { Vec3, warn } from '../../core';
import { getPipelineSceneData } from '../../rendering/pipeline-scene-data-utils';
import { director, Director } from '../../game/director';
import type { Node } from '../../scene-graph/node';
import type { Scene } from '../../scene-graph/scene';
import type { GeometryProbeVolume } from './geometry-probe-volume';
import type { LightProbesData } from './light-probe';
import { captureNeuralScene } from './neural-scene';
import { createRuntimeProbeData } from './runtime-probe-field';
import { prepareReceiverVisibility } from './neural/receiver-visibility';
import { copyProbeSceneSnapshot, ProbeGeometryGuideClient } from './neural/geometry-guide-client';
import type { ProbeGeometryPose, ProbeGeometryStatistics } from './neural/geometry-guide-client';
import type { ProbeGeometryBackendName, ProbeGeometryResidentResult } from './neural/geometry-gpu-contract';
import { lightKind, ProbeExposure, ProbeLightSources, sampleLight } from './neural/light-sources';
import type { ProbeLight, ProbeLightSample } from './neural/light-sources';
import { accumulateProbeLighting, nominalProbeSpacing, ProbeLocalReceivers } from './neural/local-receivers';
import { ProbeBounceBlend, ProbeBounceStage } from './neural/probe-bounce-stage';
import { openProbeWorker, supportsGeometryProbeWorker, usesPackagedGeometryWorker } from './neural/probe-worker';
import { RuntimeProbeGPUCoefficients } from './neural/runtime-gpu-coefficients';
import type { ProbePlacement, ProbePoint, ProbeSceneSnapshot } from './neural/types';

export interface GeometryProbeInputs {
    root: Node;
    bounds: ProbePlacement;
    positions: readonly ProbePoint[];
    origin: Readonly<Vec3>;
    scale: Readonly<Vec3>;
    highQuality: boolean;
    layoutStale: boolean;
}

export interface GeometryProbeRuntimeState {
    phase: 'idle' | 'capture' | 'prepare' | 'ready' | 'fallback';
    backend?: ProbeGeometryBackendName;
    backendReason?: string;
    captureMs?: number;
    preparationMs?: number;
    evaluationMs?: number;
    firstBounceMs?: number;
    firstBouncePublications?: number;
    totalMs?: number;
    lightCount?: number;
    statistics?: ProbeGeometryStatistics;
    resident?: GeometryProbeResidentStatistics;
    reason?: string;
}

type GeometryProbeResidentStatistics = RuntimeProbeGPUCoefficients['statistics'] & {
    submitted: number;
    lastSubmitMs: number;
};

interface LightSample {
    pose: ProbeGeometryPose;
    tint: ProbePoint;
    result?: { pose: ProbeGeometryPose; values: Float32Array; partial?: boolean };
    residentPose?: ProbeGeometryPose;
    bounce?: DeferredBounce;
    blend?: ProbeBounceBlend;
}

function setResult (sample: LightSample, pose: ProbeGeometryPose, values: Float32Array, partial = false): void {
    const last = sample.result;
    if (last && (partial || (last.partial && equalPoses(last.pose, pose)))) {
        sample.blend ??= new ProbeBounceBlend();
        sample.blend.accept(last.pose, pose, last.values, values, partial);
    } else if (last && pose.range !== undefined) {
        sample.blend ??= new ProbeBounceBlend();
        sample.blend.acceptMotion(last.pose, pose, last.values, values);
    } else sample.blend = undefined;
    sample.result = { pose, values, partial };
}

interface DeferredBounce {
    readonly pose: ProbeGeometryPose;
    readonly stage: ProbeBounceStage;
}

interface GeometryLayout {
    positions: readonly ProbePoint[];
    origin: Readonly<Vec3>;
    scale: Readonly<Vec3>;
}

interface GeometryField extends GeometryLayout {
    exposure?: ProbeExposure | null;
    diffuseReflectance?: number;
    scene: Scene;
    client: ProbeGeometryGuideClient;
    data: LightProbesData;
    input: GeometryProbeInputs;
    snapshot?: ProbeSceneSnapshot;
    coefficients: Float32Array;
    lights: Map<ProbeLight, LightSample>;
    planes?: ProbeLocalReceivers;
    evaluating: boolean;
    dirty: boolean;
    cancelBounceWait?: () => void;
    pendingFirstBounce?: DeferredBounce;
    lastScheduledLight?: ProbeLight;
    resident?: {
        publisher: RuntimeProbeGPUCoefficients;
        source: ProbeGeometryResidentResult;
        lights: readonly ProbeLight[];
        submitted: number;
        lastSubmitMs: number;
    };
}

const batchSize = 12;
const legacyComponent = 'cc.NeuralProbeVolume';
const legacyActive = 'An enabled NeuralProbeVolume already provides lighting on this node.';
const staleLayout = 'Saved probe positions are outside the volume. An automatic layout is active.';

function equalValues (a: ArrayLike<number>, b: ArrayLike<number>): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; ++i) if (a[i] !== b[i]) return false;
    return true;
}

function equalPoses (a: ProbeGeometryPose, b: ProbeGeometryPose): boolean {
    return a.range === b.range && a.aperture?.radiusSquared === b.aperture?.radiusSquared && equalValues(a.input, b.input);
}

export class GeometryProbeController {
    private _state: GeometryProbeRuntimeState = { phase: 'idle' };
    private active: GeometryField | null = null;
    private pending: ProbeGeometryGuideClient | null = null;
    private revision = 0;
    private disposed = false;
    private readonly lightSources = new ProbeLightSources();

    constructor (private readonly volume: GeometryProbeVolume, private readonly onUpdated?: () => void) {}

    public get state (): Readonly<GeometryProbeRuntimeState> {
        const resident = this.getResidentStatistics();
        return resident ? { ...this._state, resident } : this._state;
    }

    private getResidentStatistics (): GeometryProbeResidentStatistics | undefined {
        const resident = this.active?.resident;
        return resident && {
            ...resident.publisher.statistics,
            submitted: resident.submitted,
            lastSubmitMs: resident.lastSubmitMs,
        };
    }

    public getComputedLayout (): Vec3[] {
        return this.toRelativePositions(this.active);
    }

    public async generateLayout (reuseCurrent: boolean): Promise<Vec3[]> {
        if (this._state.phase === 'capture' || this._state.phase === 'prepare') return [];
        if (reuseCurrent && this.active) {
            try {
                const input = this.volume.getGeometryInputs();
                const previous = this.active.input;
                if (input.root === previous.root && input.bounds.count === previous.bounds.count
                    && equalValues(input.bounds.min, previous.bounds.min) && equalValues(input.bounds.max, previous.bounds.max)
                    && Vec3.strictEquals(input.origin, previous.origin) && Vec3.strictEquals(input.scale, previous.scale)
                    && input.positions.length === previous.positions.length
                    && input.positions.every((point, index) => equalValues(point, previous.positions[index]))) {
                    return this.getComputedLayout();
                }
            } catch {
                // Preparation reports validation errors in the same way as a runtime refresh.
            }
        }
        return this.toRelativePositions(await this.prepare(false));
    }

    public async refresh (): Promise<boolean> {
        return !!await this.prepare(true);
    }

    public async refreshSurfaceCache (): Promise<boolean> {
        return !!await this.prepare(true, true);
    }

    private toRelativePositions (layout: GeometryLayout | null): Vec3[] {
        if (!layout) return [];
        const { origin, scale, positions } = layout;
        return positions.map(([x, y, z]) => new Vec3((x - origin.x) / scale.x, (y - origin.y) / scale.y, (z - origin.z) / scale.z));
    }

    private async prepare (install: boolean, switchSurfaceCache = false): Promise<GeometryLayout | null> {
        if (this.disposed) return null;
        this.cancelRefresh();
        if (install && this.hasLegacyComponent()) {
            this.fallback(legacyActive, false);
            return null;
        }
        if (!supportsGeometryProbeWorker()) {
            this.fallback('Geometry probes require a supported Worker on this platform.', false);
            return null;
        }
        const revision = this.revision;
        const scene = this.volume.node.scene;
        const source = this.volume.sourceRoot;
        const current = (): boolean => !this.disposed && this.revision === revision && this.volume.sourceRoot === source
            && this.volume.enabledInHierarchy && this.volume.node.scene === scene && (!install || !this.hasLegacyComponent());
        const started = performance.now();
        const previousState = this._state;
        let client: ProbeGeometryGuideClient | null = null;
        let next: GeometryField | undefined;
        let installed = false;
        try {
            const input = this.volume.getGeometryInputs();
            const { origin, scale } = input;
            this._state = { phase: 'capture' };
            const lightDomain = this.volume.lightDomain ?? input.bounds;
            const previous = switchSurfaceCache && this.active?.input.root === input.root ? this.active.snapshot : undefined;
            const reusable = previous && equalValues(previous.lightDomain.min, lightDomain.min)
                && equalValues(previous.lightDomain.max, lightDomain.max) ? previous : undefined;
            const snapshot = reusable ? copyProbeSceneSnapshot(reusable)
                : (await captureNeuralScene(input.root, lightDomain, () => !current())).snapshot;
            if (!current()) return null;
            if (!snapshot.positions.length) throw new Error('No supported opaque static geometry was found in the capture root.');
            const captured = performance.now();
            this._state = { phase: 'prepare', captureMs: captured - started };
            const preference = install ? this.volume.experimentalGeometryBackend : 'worker';
            client = new ProbeGeometryGuideClient(openProbeWorker(this.volume.workerScriptPath), preference);
            this.pending = client;
            const { min, max } = input.bounds;
            const receiverDistance = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * 1.001;
            const asset = this.volume.surfaceCacheAsset;
            const hasCache = asset?.validate();
            const surfaceCache = this.volume.useSurfaceCache && hasCache && asset ? asset.buffer().slice(0) : null;
            const retained = reusable ?? (install && hasCache ? copyProbeSceneSnapshot(snapshot) : undefined);
            const prepared = await client.prepare(
                snapshot,
                input.positions.length ? input.positions : null,
                receiverDistance,
                {
                    placement: input.bounds,
                    spotRays: input.highQuality ? 96 : 48,
                    maximumBounces: this.volume.maximumBounces,
                    surfaceCache,
                    runtimePaths: 'geometry',
                },
            );
            if (!current()) return null;
            const { positions, statistics, occluders } = prepared;
            if (positions.length !== input.bounds.count || !positions.every((point) => point.every((x, i) => x >= min[i] && x <= max[i]))) {
                throw new Error('Geometry probe preparation returned positions outside the volume.');
            }
            if (!install) {
                this._state = this.active ? previousState : {
                    phase: 'idle',
                    captureMs: captured - started,
                    preparationMs: performance.now() - captured,
                    statistics,
                };
                return { positions, origin, scale };
            }
            const worldPositions = positions.map(([x, y, z]) => new Vec3(x, y, z));
            const data = createRuntimeProbeData(worldPositions);
            const query = await prepareReceiverVisibility(worldPositions, prepared, client, this.volume.receiverVisibilityCacheAsset, current);
            if (!query || !current()) return null;
            data.setRuntimeMovableVisibility(query);
            next = {
                scene,
                client,
                data,
                input,
                snapshot: retained,
                diffuseReflectance: snapshot.diffuseReflectance,
                positions,
                origin,
                scale,
                coefficients: new Float32Array(positions.length * 27),
                lights: new Map(),
                evaluating: false,
                dirty: true,
            };
            const preparedAt = performance.now();
            this.syncLights(next);
            const evaluationMs = await this.evaluate(next, current);
            if (!current()) return null;
            if (client.backend === 'worker') this.preparePlanes(next);
            this.publish(next);
            this.volume.setGeometryField(data, input.bounds);
            if (this.active) this.releaseField(this.active);
            this.active = next;
            installed = true;
            this._state = {
                phase: 'ready',
                backend: client.backend,
                backendReason: client.backendReason,
                captureMs: captured - started,
                preparationMs: preparedAt - captured,
                evaluationMs,
                totalMs: performance.now() - started,
                lightCount: next.lights.size,
                statistics: { ...statistics, receiverVisibility: occluders ? 'triangles' : 'depth' },
                reason: input.layoutStale ? staleLayout : undefined,
            };
            this.onUpdated?.();
            return next;
        } catch (error) {
            if (current()) {
                if (this.active && (!install || this.onUpdated || switchSurfaceCache)) {
                    const reason = `Geometry probe preparation failed. Previous lighting remains active. ${String(error)}`;
                    this._state = { ...previousState, phase: 'ready', reason };
                    warn(reason);
                } else this.fallback(String(error));
            }
            return null;
        } finally {
            if (this.pending === client) this.pending = null;
            if (!installed) {
                if (next) this.releaseField(next);
                else client?.destroy();
            }
            if (this.revision === revision && (this._state.phase === 'capture' || this._state.phase === 'prepare')) {
                this._state = { phase: this.active ? 'ready' : 'idle' };
            }
        }
    }

    public update (): void {
        if (this.disposed) return;
        if (this.hasLegacyComponent()) {
            if (this._state.reason !== legacyActive) {
                this.cancelRefresh();
                this.fallback(legacyActive, false);
            }
            return;
        }
        if (this._state.reason === legacyActive) {
            this.refresh().catch(warn);
            return;
        }
        const field = this.active;
        if (!field) return;
        if (field.scene !== this.volume.node.scene) {
            this.clear();
            this.lightSources.reset();
            this.refresh().catch(warn);
            return;
        }
        const current = (): boolean => !this.disposed && this.active === field;
        const changedPose = this.syncLights(field);
        for (const sample of field.lights.values()) {
            if (sample.result && sample.blend?.advance(sample.result.values)) field.dirty = true;
        }
        this.publish(field);
        if (this.usesDeferredBounces(field)) {
            if (changedPose && !field.evaluating) this.advanceBounces(field);
            return;
        }
        if (field.lastScheduledLight) this.stopBounces(field);
        if (field.evaluating || !changedPose) return;
        this.evaluate(field, current).then((milliseconds) => {
            if (!current() || milliseconds === undefined) return;
            if (this._state.phase === 'ready') {
                const backend = field.client.backend;
                const backendReason = field.client.backendReason;
                this._state = { ...this._state, evaluationMs: milliseconds, lightCount: field.lights.size, backend, backendReason };
            }
            this.publish(field);
        }).catch((error: unknown) => {
            if (current()) this.fallback(String(error));
        });
    }

    public cancelRefresh (): void {
        ++this.revision;
        this.pending?.destroy();
        this.pending = null;
        if (this._state.phase === 'capture' || this._state.phase === 'prepare') {
            this._state = { ...this._state, phase: this.active ? 'ready' : 'idle' };
        }
    }

    public dispose (): void {
        this.disposed = true;
        this.cancelRefresh();
        this.clear();
        this.lightSources.reset();
    }

    private clear (): void {
        const hadField = !!this.active;
        if (this.active) this.releaseField(this.active);
        this.active = null;
        this.volume.setGeometryField(null);
        if (hadField) this.onUpdated?.();
    }

    private fallback (reason: string, log = true): void {
        this.clear();
        this._state = { phase: 'fallback', reason };
        if (log) warn(`Geometry probes restored scene lighting. ${reason}`);
    }

    private hasLegacyComponent (): boolean {
        return this.volume.node.getComponent(legacyComponent)?.enabledInHierarchy === true;
    }

    private releaseField (field: GeometryField): void {
        field.cancelBounceWait?.();
        this.stopBounces(field);
        field.planes?.dispose();
        field.data.setRuntimePlanarReceivers(null);
        field.data.setRuntimeCoarsePlaneReceivers(null);
        this.releaseResident(field);
        field.client.destroy();
    }

    // A single visible probe can be a poor proxy for a large surface beyond
    // a doorway. Reuse this Worker's BVH, cached plane paths and bounded
    // scheduler for sparse planes only. Packaged Workers prioritize motion.
    private preparePlanes (field: GeometryField): void {
        const { client, data } = field;
        const { min, max } = field.input.bounds;
        const center = Vec3.lerp(new Vec3(), new Vec3(...min), new Vec3(...max), 0.5);
        const area = (Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * 0.02) ** 2;
        const spacing = nominalProbeSpacing(max[0] - min[0], max[1] - min[1], max[2] - min[2], field.input.bounds.count);
        field.planes = new ProbeLocalReceivers({
            prepareReceivers: (_, sites, rays) => client.preparePlanarReceivers(sites, rays),
            evaluateReceivers: (poses, size) => client.evaluatePlanarReceivers(poses, size),
        }, center, () => {
            if (this.active === field) this.onUpdated?.();
        }, undefined, 'fallback', area, usesPackagedGeometryWorker, spacing);
        data.setRuntimePlanarReceivers(field.planes);
        data.setRuntimeCoarsePlaneReceivers(field.planes);
    }

    private releaseResident (field: GeometryField): void {
        const resident = field.resident;
        if (!resident) return;
        field.data.setRuntimeGPUCoefficients(null);
        resident.publisher.destroy();
        resident.source.release();
        field.resident = undefined;
    }

    private syncLights (field: GeometryField): boolean {
        const useResident = field.client.backend === 'webgpu-resident';
        let changedPose = false;
        const obsolete = new Set(field.lights.keys());
        const scene = this.volume.node.scene;
        const lights = this.lightSources.collect(scene, this.volume.lights);
        if (!this.volume.automaticProbeExposure || !getPipelineSceneData().isHDR) {
            field.exposure = undefined;
        } else if (field.exposure === undefined && lights.length) {
            // A runtime geometry solver sharing an authored neural volume's domain
            // also shares its units, including the legacy scale of older assets.
            const paired = this.volume.lightDomain && this.volume.node.getComponent(legacyComponent) as { automaticProbeExposure?: boolean } | null;
            field.exposure = paired?.automaticProbeExposure !== false
                ? new ProbeExposure(scene, field.input.bounds, field.diffuseReflectance) : null;
        }
        const read = (light: ProbeLight, scale: number): ProbeLightSample | null => (
            sampleLight(light, field.input.bounds, this.volume.indirectIntensity * scale, true, true)
        );
        const batch = field.exposure?.sync(lights, read, this.volume);
        for (let i = 0; i < lights.length; ++i) {
            const light = lights[i];
            const sampled = batch ? batch[i] : read(light, this.volume.getLightIndirectScale(light));
            if (!sampled) continue;
            obsolete.delete(light);
            const pose = { input: sampled.input, kind: lightKind(light), range: sampled.range, aperture: sampled.aperture };
            const existing = field.lights.get(light);
            if (!existing) {
                field.lights.set(light, { pose, tint: sampled.tint });
                changedPose = true;
            } else {
                if (!equalPoses(existing.pose, pose)) existing.pose = pose;
                const applied = useResident ? existing.residentPose : existing.result?.pose;
                if (!applied || !equalPoses(applied, pose) || (!useResident && existing.result?.partial)) changedPose = true;
                if (!equalValues(existing.tint, sampled.tint)) {
                    existing.tint = sampled.tint;
                    field.dirty = true;
                }
            }
        }
        for (const light of obsolete) {
            this.stopBounce(field, field.lights.get(light)!);
            field.lights.delete(light);
            field.dirty = true;
            if (useResident) changedPose = true;
        }
        if (this.active === field && this._state.phase === 'ready' && this._state.lightCount !== field.lights.size) {
            this._state = { ...this._state, lightCount: field.lights.size };
        }
        return changedPose;
    }

    private usesDeferredBounces (field: GeometryField): boolean {
        return (usesPackagedGeometryWorker ? field.client.supportsDeferredBounces : PREVIEW && !MINIGAME)
            && this.volume.experimentalProgressiveBounces && field.client.backend === 'worker';
    }

    private advanceBounces (field: GeometryField): void {
        const lights = Array.from(field.lights);
        for (const [, sample] of lights) {
            const bounce = sample.bounce;
            // Let the first pass already in flight provide a sample, even if the
            // lamp moves faster than that pass. Refinements must match the current pose.
            if (bounce && bounce !== field.pendingFirstBounce && !equalPoses(bounce.pose, sample.pose)) this.stopBounce(field, sample);
        }
        if (field.pendingFirstBounce) return;

        const next = lights.findIndex(([light]) => light === field.lastScheduledLight) + 1;
        for (let i = 0; i < lights.length; ++i) {
            const [light, sample] = lights[(next + i) % lights.length];
            if (sample.bounce || (sample.result && !sample.result.partial && equalPoses(sample.result.pose, sample.pose))) continue;
            this.startBounce(field, light, sample).catch(warn);
            return;
        }
    }

    private async startBounce (field: GeometryField, light: ProbeLight, sample: LightSample): Promise<void> {
        const pose = sample.pose;
        const bounce: DeferredBounce = { pose, stage: new ProbeBounceStage() };
        const { stage } = bounce;
        const started = performance.now();
        const current = (): boolean => !this.disposed && this.active === field
            && sample.bounce === bounce && this.usesDeferredBounces(field);
        field.pendingFirstBounce = sample.bounce = bounce;
        field.lastScheduledLight = light;

        const publishFirst = async (firstBounce: Float32Array): Promise<boolean> => {
            // The first pass is free to advance next frame even if this stage is
            // waiting for its draw or finishing the additional bounces.
            if (field.pendingFirstBounce === bounce) field.pendingFirstBounce = undefined;
            if (!current()) return false;
            this.syncLights(field);
            if (!current()) return false;
            if (!equalPoses(sample.pose, pose) && sample.result && equalPoses(sample.result.pose, sample.pose)) return false;
            setResult(sample, pose, firstBounce, true);
            field.dirty = true;
            const firstBounceMs = performance.now() - started;
            this._state = {
                ...this._state,
                evaluationMs: firstBounceMs,
                firstBounceMs,
                firstBouncePublications: (this._state.firstBouncePublications ?? 0) + 1,
            };
            this.publish(field);
            if (stage.aborted || !equalPoses(sample.pose, pose)) {
                // A slow first result remains useful while moving, but don't wait for a cancellation round trip.
                stage.abort();
                return false;
            }
            await stage.waitForDraw();
            if (!current()) return false;
            this.syncLights(field);
            return current() && equalPoses(sample.pose, pose);
        };
        try {
            const values = await field.client.evaluateProgressively(pose, field.coefficients.length, publishFirst, stage);
            if (!values || !current()) return;
            this.syncLights(field);
            if (!current() || !equalPoses(sample.pose, pose)) return;
            setResult(sample, pose, values);
            field.dirty = true;
            this._state = { ...this._state, evaluationMs: performance.now() - started };
            this.publish(field);
        } catch (error) {
            if (current()) this.fallback(String(error));
        } finally {
            if (field.pendingFirstBounce === bounce) field.pendingFirstBounce = undefined;
            if (sample.bounce === bounce) sample.bounce = undefined;
        }
    }

    private stopBounce (field: GeometryField, sample: LightSample): void {
        const bounce = sample.bounce;
        if (!bounce) return;
        sample.bounce = undefined;
        if (field.pendingFirstBounce === bounce) field.pendingFirstBounce = undefined;
        bounce.stage.abort();
    }

    private stopBounces (field: GeometryField): void {
        for (const sample of field.lights.values()) this.stopBounce(field, sample);
        field.lastScheduledLight = undefined;
    }

    private async evaluate (field: GeometryField, current: () => boolean): Promise<number | undefined> {
        field.evaluating = true;
        const started = performance.now();
        try {
            if (field.client.backend === 'webgpu-resident' && await this.evaluateResident(field, current, started)) {
                return performance.now() - started;
            }
            if (!current()) return undefined;
            const pending = Array.from(field.lights.entries()).filter(([, { result, pose }]) => (
                !result || result.partial || !equalPoses(result.pose, pose)
            ));
            if (!pending.length) return undefined;
            // Compatibility for earlier packaged Workers that can pause but cannot interrupt a resumed solve.
            const progressive = usesPackagedGeometryWorker && !field.client.supportsDeferredBounces
                && this.volume.experimentalProgressiveBounces && field === this.active;
            const limit = progressive ? 1 : batchSize;
            for (let index = 0; index < pending.length; index += limit) {
                const batch = pending.slice(index, index + limit).filter(([light, sample]) => field.lights.get(light) === sample);
                if (!batch.length) continue;
                const poses = batch.map(([, sample]) => sample.pose);
                let results: Float32Array[];
                if (progressive) {
                    const [[light, sample]] = batch;
                    const pose = poses[0];
                    // eslint-disable-next-line no-await-in-loop -- A single transport request uses the cache for both bounce stages.
                    const value = await field.client.evaluateProgressively(pose, field.coefficients.length, async (firstBounce) => {
                        if (!current()) return false;
                        this.syncLights(field);
                        if (field.lights.get(light) !== sample) return false;
                        setResult(sample, pose, firstBounce, true);
                        field.dirty = true;
                        this._state = {
                            ...this._state,
                            firstBounceMs: performance.now() - started,
                            firstBouncePublications: (this._state.firstBouncePublications ?? 0) + 1,
                        };
                        this.publish(field);
                        if (!equalPoses(sample.pose, pose)) return false;
                        await this.waitForFirstBounceDraw(field);
                        if (!current()) return false;
                        this.syncLights(field);
                        return field.lights.get(light) === sample && equalPoses(sample.pose, pose);
                    });
                    if (!value) continue;
                    results = [value];
                } else {
                    // eslint-disable-next-line no-await-in-loop -- Bound each Worker request while preserving one update in flight.
                    results = await field.client.evaluate(poses, field.coefficients.length);
                }
                if (!current()) return undefined;
                this.syncLights(field);
                for (const [resultIndex, [light, sample]] of batch.entries()) {
                    if (field.lights.get(light) !== sample) continue;
                    // The preview already follows a moving lamp. Higher bounces only refine its matching pose.
                    if (progressive && sample.result?.partial && !equalPoses(sample.pose, poses[resultIndex])) continue;
                    setResult(sample, poses[resultIndex], results[resultIndex]);
                    field.dirty = true;
                }
            }
            return performance.now() - started;
        } finally {
            field.evaluating = false;
        }
    }

    private waitForFirstBounceDraw (field: GeometryField): Promise<void> {
        return new Promise((resolve) => {
            const finished = (): void => {
                field.cancelBounceWait = undefined;
                resolve();
            };
            field.cancelBounceWait = (): void => {
                director.off(Director.EVENT_AFTER_DRAW, finished);
                finished();
            };
            director.once(Director.EVENT_AFTER_DRAW, finished);
        });
    }

    private async evaluateResident (field: GeometryField, current: () => boolean, started: number): Promise<boolean> {
        const batch = Array.from(field.lights.entries());
        if (!batch.length) return true;
        const poses = batch.map(([, sample]) => sample.pose);
        const source = await field.client.evaluateResident(poses);
        const submissionMs = performance.now() - started;
        if (!source) return false;
        let newPublisher: RuntimeProbeGPUCoefficients | undefined;
        try {
            if (!current()) return false;
            const previous = field.resident;
            if (!previous) {
                newPublisher = await RuntimeProbeGPUCoefficients.create(source.device, source.probeCount, (error) => {
                    if (this.active === field || current()) field.client.fallbackFromResident(error);
                });
            }
            const publisher = previous?.publisher ?? newPublisher;
            if (!publisher || !current() || field.client.backend !== 'webgpu-resident') return false;
            this.syncLights(field);
            // Do not reweight a stale resident batch after another lamp joined.
            if (field.exposure && (field.lights.size !== batch.length
                || batch.some(([light, sample]) => field.lights.get(light) !== sample))) return true;
            for (const [index, [light, sample]] of batch.entries()) {
                if (field.lights.get(light) === sample) sample.residentPose = poses[index];
            }
            const resident = {
                publisher,
                source,
                lights: batch.map(([light]) => light),
                submitted: (previous?.submitted ?? 0) + 1,
                lastSubmitMs: submissionMs,
            };
            this.publishResident(field, resident);
            field.resident = resident;
            field.data.setRuntimeGPUCoefficients(field.lights.size ? publisher : null);
            previous?.source.release();
            field.dirty = false;
            if (field === this.active) this.onUpdated?.();
            return true;
        } catch (error) {
            field.client.fallbackFromResident(error);
            return false;
        } finally {
            if (field.resident?.source !== source) {
                newPublisher?.destroy();
                source.release();
            }
        }
    }

    private publishResident (field: GeometryField, resident: NonNullable<GeometryField['resident']>): void {
        const tints = new Float32Array(resident.lights.length * 4);
        for (const [index, light] of resident.lights.entries()) {
            const tint = field.lights.get(light)?.tint;
            if (tint) tints.set(tint, index * 4);
        }
        resident.publisher.publish(resident.source.buffer, tints);
    }

    private publish (field: GeometryField): void {
        if (!field.dirty) return;
        // Keep the last complete field until the new lamp's first bounce.
        // An explicitly empty light list still clears the field immediately.
        if (field.exposure && field.data.hasRuntimeCoefficients) {
            const resident = field.client.backend === 'webgpu-resident';
            for (const sample of field.lights.values()) {
                if (resident ? !sample.residentPose : !sample.result) return;
            }
        }
        field.dirty = false;
        if (field.resident && field.client.backend === 'webgpu-resident') {
            try {
                if (field.lights.size) this.publishResident(field, field.resident);
                else field.data.setRuntimeGPUCoefficients(null);
            } catch (error) {
                field.client.fallbackFromResident(error);
            }
            if (field === this.active) this.onUpdated?.();
            return;
        }
        const { coefficients } = field;
        coefficients.fill(0);
        let hasResult = false;
        for (const { result, tint, blend } of field.lights.values()) {
            if (!result) continue;
            accumulateProbeLighting(coefficients, blend?.values ?? result.values, tint);
            hasResult = true;
        }
        // A lamp swap removes the old sample before the Worker returns the first
        // new bounce. Keep the published field and planes together until then.
        // An empty light set is an explicit blackout and must clear immediately.
        if (!hasResult && field.lights.size) return;
        field.planes?.setLights(Array.from(field.lights, ([light, sample]) => ({
            ...sample.pose, id: light.uuid, tint: sample.tint,
        })));
        this.releaseResident(field);
        field.data.setRuntimeCoefficients(hasResult ? coefficients : null);
        if (field === this.active) this.onUpdated?.();
    }
}
