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

import { Light } from '../../3d/lights/light-component';
import { Vec3, warn } from '../../core';
import type { Node } from '../../scene-graph/node';
import type { Scene } from '../../scene-graph/scene';
import type { GeometryProbeVolume } from './geometry-probe-volume';
import type { LightProbesData } from './light-probe';
import { captureNeuralScene } from './neural-scene';
import { createRuntimeProbeData } from './runtime-probe-field';
import { createExactProbeVisibility } from './neural/exact-probe-visibility';
import { ProbeGeometryGuideClient } from './neural/geometry-guide-client';
import type { ProbeGeometryPose, ProbeGeometryStatistics } from './neural/geometry-guide-client';
import { isProbeLight, lightKind, sampleLight } from './neural/light-sources';
import type { ProbeLight } from './neural/light-sources';
import { accumulateProbeLighting } from './neural/local-receivers';
import { createProbeDepthVisibility } from './neural/probe-visibility';
import { openProbeWorker, supportsGeometryProbeWorker } from './neural/probe-worker';
import type { ProbePlacement, ProbePoint } from './neural/types';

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
    captureMs?: number;
    preparationMs?: number;
    evaluationMs?: number;
    totalMs?: number;
    lightCount?: number;
    statistics?: ProbeGeometryStatistics;
    reason?: string;
}

interface LightSample {
    pose: ProbeGeometryPose;
    tint: ProbePoint;
    result?: { pose: ProbeGeometryPose; values: Float32Array };
}

interface GeometryLayout {
    positions: readonly ProbePoint[];
    origin: Readonly<Vec3>;
    scale: Readonly<Vec3>;
}

interface GeometryField extends GeometryLayout {
    scene: Scene;
    client: ProbeGeometryGuideClient;
    data: LightProbesData;
    input: GeometryProbeInputs;
    coefficients: Float32Array;
    lights: Map<ProbeLight, LightSample>;
    evaluating: boolean;
    dirty: boolean;
}

const batchSize = 12;
const discoverIntervalMs = 250;
const legacyComponent = 'cc.NeuralProbeVolume';
const legacyActive = 'An enabled NeuralProbeVolume already provides lighting on this node.';
const staleLayout = 'Saved probe positions are outside the volume. An automatic layout is active.';

function equalValues (a: ArrayLike<number>, b: ArrayLike<number>): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; ++i) if (a[i] !== b[i]) return false;
    return true;
}

function equalPoses (a: ProbeGeometryPose, b: ProbeGeometryPose): boolean {
    return a.range === b.range && equalValues(a.input, b.input);
}

export class GeometryProbeController {
    private _state: GeometryProbeRuntimeState = { phase: 'idle' };
    private active: GeometryField | null = null;
    private pending: ProbeGeometryGuideClient | null = null;
    private revision = 0;
    private disposed = false;
    private discovered: ProbeLight[] = [];
    private nextDiscovery = 0;

    constructor (private readonly volume: GeometryProbeVolume, private readonly onUpdated?: () => void) {}

    public get state (): Readonly<GeometryProbeRuntimeState> {
        return this._state;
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

    private toRelativePositions (layout: GeometryLayout | null): Vec3[] {
        if (!layout) return [];
        const { origin, scale, positions } = layout;
        return positions.map(([x, y, z]) => new Vec3((x - origin.x) / scale.x, (y - origin.y) / scale.y, (z - origin.z) / scale.z));
    }

    private async prepare (install: boolean): Promise<GeometryLayout | null> {
        if (this.disposed) return null;
        this.cancelRefresh();
        if (install && this.hasLegacyComponent()) {
            this.fallback(legacyActive, false);
            return null;
        }
        if (!supportsGeometryProbeWorker()) {
            this.fallback('Geometry probes require a Web Worker on this platform.', false);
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
        let installed = false;
        try {
            const input = this.volume.getGeometryInputs();
            const { origin, scale } = input;
            this._state = { phase: 'capture' };
            const { snapshot, diagnostics } = await captureNeuralScene(input.root, input.bounds, () => !current());
            if (!current()) return null;
            if (!diagnostics.sourceTriangles) throw new Error('No supported opaque static geometry was found in the capture root.');
            const captured = performance.now();
            this._state = { phase: 'prepare', captureMs: captured - started };
            client = new ProbeGeometryGuideClient(openProbeWorker());
            this.pending = client;
            const { min, max } = input.bounds;
            const receiverDistance = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * 1.001;
            const { positions, statistics, visibility, occluders } = await client.prepare(
                snapshot,
                input.positions.length ? input.positions : null,
                receiverDistance,
                { placement: input.bounds, spotRays: input.highQuality ? 96 : 48 },
            );
            if (!current()) return null;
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
            const receiverVisibility = occluders
                ? createExactProbeVisibility(worldPositions, occluders)
                : createProbeDepthVisibility(worldPositions, visibility);
            data.setRuntimeMovableVisibility(receiverVisibility);
            const next: GeometryField = {
                scene,
                client,
                data,
                input,
                positions,
                origin,
                scale,
                coefficients: new Float32Array(positions.length * 27),
                lights: new Map(),
                evaluating: false,
                dirty: true,
            };
            const prepared = performance.now();
            this.syncLights(next);
            const evaluationMs = await this.evaluate(next, current);
            if (!current()) return null;
            this.publish(next);
            this.volume.setGeometryField(data, input.bounds);
            this.active?.client.destroy();
            this.active = next;
            installed = true;
            this._state = {
                phase: 'ready',
                captureMs: captured - started,
                preparationMs: prepared - captured,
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
                if (this.active && (!install || this.onUpdated)) {
                    const reason = `Geometry probe preparation failed. Previous lighting remains active. ${String(error)}`;
                    this._state = { ...previousState, phase: 'ready', reason };
                    warn(reason);
                } else this.fallback(String(error));
            }
            return null;
        } finally {
            if (this.pending === client) this.pending = null;
            if (!installed) client?.destroy();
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
            this.nextDiscovery = 0;
            this.refresh().catch(warn);
            return;
        }
        const current = (): boolean => !this.disposed && this.active === field;
        const changedPose = this.syncLights(field);
        this.publish(field);
        if (field.evaluating || !changedPose) return;
        this.evaluate(field, current).then((milliseconds) => {
            if (!current() || milliseconds === undefined) return;
            if (this._state.phase === 'ready') {
                this._state = { ...this._state, evaluationMs: milliseconds, lightCount: field.lights.size };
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
        this.discovered.length = 0;
    }

    private clear (): void {
        const hadField = !!this.active;
        this.active?.client.destroy();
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

    private getLights (): readonly ProbeLight[] {
        const scene = this.volume.node.scene;
        const current = (light: Light | null): light is ProbeLight => isProbeLight(light) && light.isValid && light.node.scene === scene;
        if (this.volume.lights.length) return this.volume.lights.filter(current);
        const now = performance.now();
        if (now >= this.nextDiscovery) {
            this.nextDiscovery = now + discoverIntervalMs;
            this.discovered = scene?.getComponentsInChildren(Light).filter(current) ?? [];
        }
        return this.discovered;
    }

    private syncLights (field: GeometryField): boolean {
        let changedPose = false;
        const obsolete = new Set(field.lights.keys());
        for (const light of new Set(this.getLights())) {
            if (!light.isValid || light.node.scene !== this.volume.node.scene) continue;
            const intensity = this.volume.indirectIntensity * this.volume.getLightIndirectScale(light);
            const sampled = sampleLight(light, field.input.bounds, intensity, true, true);
            if (!sampled) continue;
            obsolete.delete(light);
            const pose = { input: sampled.input, kind: lightKind(light), range: sampled.range };
            const existing = field.lights.get(light);
            if (!existing) {
                field.lights.set(light, { pose, tint: sampled.tint });
                changedPose = true;
            } else {
                if (!equalPoses(existing.pose, pose)) existing.pose = pose;
                if (!existing.result || !equalPoses(existing.result.pose, pose)) changedPose = true;
                if (!equalValues(existing.tint, sampled.tint)) {
                    existing.tint = sampled.tint;
                    field.dirty = true;
                }
            }
        }
        for (const light of obsolete) {
            field.lights.delete(light);
            field.dirty = true;
        }
        if (this.active === field && this._state.phase === 'ready' && this._state.lightCount !== field.lights.size) {
            this._state = { ...this._state, lightCount: field.lights.size };
        }
        return changedPose;
    }

    private async evaluate (field: GeometryField, current: () => boolean): Promise<number | undefined> {
        const pending = Array.from(field.lights.entries()).filter(([, sample]) => !sample.result || !equalPoses(sample.result.pose, sample.pose));
        if (!pending.length) return undefined;
        field.evaluating = true;
        const started = performance.now();
        try {
            for (let index = 0; index < pending.length; index += batchSize) {
                const batch = pending.slice(index, index + batchSize).filter(([light, sample]) => field.lights.get(light) === sample);
                if (!batch.length) continue;
                const poses = batch.map(([, sample]) => sample.pose);
                // eslint-disable-next-line no-await-in-loop -- Bound each Worker request while preserving one update in flight.
                const results = await field.client.evaluate(poses, field.coefficients.length);
                if (!current()) return undefined;
                this.syncLights(field);
                for (const [resultIndex, [light, sample]] of batch.entries()) {
                    if (field.lights.get(light) !== sample) continue;
                    // A moving light may advance during evaluation. Publish the last completed pose and sample the newest next update.
                    sample.result = { pose: poses[resultIndex], values: results[resultIndex] };
                    field.dirty = true;
                }
            }
            return performance.now() - started;
        } finally {
            field.evaluating = false;
        }
    }

    private publish (field: GeometryField): void {
        if (!field.dirty) return;
        field.dirty = false;
        const { coefficients } = field;
        coefficients.fill(0);
        let hasResult = false;
        for (const { result, tint } of field.lights.values()) {
            if (!result) continue;
            accumulateProbeLighting(coefficients, result.values, tint);
            hasResult = true;
        }
        field.data.setRuntimeCoefficients(hasResult ? coefficients : null);
        if (field === this.active) this.onUpdated?.();
    }
}
