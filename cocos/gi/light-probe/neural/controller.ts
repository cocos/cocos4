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

import { Vec3 } from '../../../core';
import type { NeuralProbeVolume } from '../neural-probe-volume';
import type { LightProbesData } from '../light-probe';
import { readModel, sceneModelKey, trainingOptions, writeModel } from './cache';
import { createProbeInference } from './inference';
import type { ProbeInference } from './inference';
import type { ProbeModel, ProbePlacement, ProbePoint, ProbeSceneSnapshot } from './types';
import { neuralProbeWorkerSource } from './worker-source';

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
    verification?: { values: number; maxError: number };
    inference?: { position: ProbePoint; milliseconds: number };
    error?: string;
    cacheNotice?: string;
}

export interface NeuralProbeController {
    readonly state: Readonly<NeuralProbeRuntimeState>;
    start(force?: boolean): Promise<void>;
    update(): void;
    dispose(): void;
}

interface ActiveModel {
    model: ProbeModel;
    data: LightProbesData;
    inference: ProbeInference;
    lastPosition: ProbePoint | null;
    lastTint: ProbePoint;
    radiance: Float32Array;
    coefficients: Float32Array;
}

const bandGains = [Math.PI, 2 * Math.PI / 3, 2 * Math.PI / 3, 2 * Math.PI / 3, Math.PI / 4,
    Math.PI / 4, Math.PI / 4, Math.PI / 4, Math.PI / 4];
const noLight: ProbePoint = [0, 0, 0];
function linear (value: number): number {
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function readLight (volume: NeuralProbeVolume, model: ProbeModel): { position: ProbePoint; tint: ProbePoint } {
    const source = volume.light;
    if (!source) throw new Error('A NeuralProbeVolume needs a SphereLight.');
    const { x, y, z } = source.node.worldPosition;
    const { min, max } = model.lightDomain;
    const position: ProbePoint = [x, y, z];
    // The model only represents lights in its training volume. Clamping
    // would leave an interior light active after the real light has left.
    if (!source.enabledInHierarchy
        || !position.every((value, axis) => value >= min[axis] && value <= max[axis])) {
        return { position, tint: noLight };
    }
    const { r, g, b } = source.color;
    // The trained unit source is scaled to the renderer's probe exposure units.
    const gain = source.luminousFlux * (0.08 / (4 * Math.PI)) * volume.indirectIntensity;
    return { position, tint: [linear(r / 255) * gain, linear(g / 255) * gain, linear(b / 255) * gain] };
}

function publish (active: ActiveModel, tint: ProbePoint): void {
    const { coefficients, radiance, data } = active;
    if (same(tint, noLight)) {
        data.setRuntimeCoefficients(null);
    } else {
        for (let i = 0; i < radiance.length; ++i) {
            coefficients[i] = radiance[i] * bandGains[Math.floor(i / 3) % 9] * tint[i % 3];
        }
        data.setRuntimeCoefficients(coefficients);
    }
    active.lastTint = tint;
}

function same (a: ProbePoint, b: ProbePoint): boolean {
    return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export function createNeuralProbeController (volume: NeuralProbeVolume): NeuralProbeController {
    let state: NeuralProbeRuntimeState = {
        phase: 'idle', progress: 0, trainingRuns: 0, cacheHit: false,
        cacheReadMs: 0, captureMs: 0, keyMs: 0, workerMs: 0, activationMs: 0, totalMs: 0,
    };
    let active: ActiveModel | null = null;
    let pending: Promise<void> | null = null;
    let cancelTraining: (() => void) | null = null;
    let generation = 0;
    let disposed = false;

    const change = (patch: Partial<NeuralProbeRuntimeState>): void => { state = { ...state, ...patch }; };

    function train (snapshot: ProbeSceneSnapshot, placement: ProbePlacement): Promise<ProbeModel> {
        change({ phase: 'worker', progress: 0, trainingRuns: state.trainingRuns + 1 });
        const url = URL.createObjectURL(new Blob([neuralProbeWorkerSource], { type: 'text/javascript' }));
        let worker: Worker;
        try {
            worker = new Worker(url);
        } finally {
            URL.revokeObjectURL(url);
        }
        return new Promise((resolve, reject) => {
            const close = (): void => {
                worker.terminate();
                cancelTraining = null;
            };
            cancelTraining = (): void => { close(); reject(new Error('Neural probe training cancelled.')); };
            worker.onmessage = ({ data }): void => {
                if (data.type === 'progress') {
                    change({ phase: data.phase, progress: data.progress });
                    return;
                }
                close();
                if (data.type === 'result') resolve(data.artifact);
                else reject(new Error(data.message));
            };
            worker.onerror = (error): void => { close(); reject(new Error(error.message || 'Neural probe Worker failed to start.')); };
            try {
                worker.postMessage({ type: 'train-volume', snapshot, placement, options: trainingOptions },
                    [snapshot.positions.buffer, snapshot.albedos.buffer, snapshot.twoSided.buffer]);
            } catch (error) {
                close();
                reject(error);
            }
        });
    }

    async function prepare (id: number, force: boolean): Promise<void> {
        const started = performance.now();
        const current = (): boolean => !disposed && generation === id;
        const { min, max } = volume.getWorldBounds();
        const placement: ProbePlacement = {
            min: [min.x, min.y, min.z], max: [max.x, max.y, max.z], count: volume.probeCount,
        };
        change({
            phase: 'capture', progress: 0, cacheHit: false, cacheReadMs: 0, workerMs: 0,
            error: undefined, inference: undefined, verification: undefined, cacheNotice: undefined,
        });
        const { snapshot, diagnostics } = await volume.captureScene();
        if (!current()) return;
        change({ phase: 'cache', captureMs: performance.now() - started, captureDiagnostics: diagnostics });
        if (!diagnostics.sourceTriangles) {
            throw new Error('NeuralProbeVolume found no readable static triangles with supported opaque standard materials.');
        }
        const keyStarted = performance.now();
        let key: string | undefined;
        let model: ProbeModel | null = null;
        try {
            key = await sceneModelKey(snapshot, placement);
            change({ keyMs: performance.now() - keyStarted });
            if (!force) {
                const readStarted = performance.now();
                model = await readModel(key, placement);
                change({ cacheHit: !!model, cacheReadMs: performance.now() - readStarted });
            }
        } catch (error) {
            if (current()) change({ cacheNotice: String(error) });
        }
        if (!current()) return;
        const fresh = !model;
        if (!model) {
            const workerStarted = performance.now();
            model = await train(snapshot, placement);
            if (!current()) return;
            change({ workerMs: performance.now() - workerStarted });
        }

        const activationStarted = performance.now();
        change({ phase: 'activate', progress: 1 });
        const inference = createProbeInference(model);
        try {
            if (volume.verifyInference) {
                let maxError = 0;
                let values = 0;
                for (const { position, expected } of model.validation) {
                    const actual = await inference.run(position);
                    if (!current()) { inference.destroy(); return; }
                    for (let i = 0; i < expected.length; ++i) {
                        maxError = Math.max(maxError, Math.abs(actual[i] - expected[i]));
                        ++values;
                    }
                }
                if (!values || !(maxError < 1e-4)) throw new Error('Neural probe WebGPU parity check failed.');
                change({ verification: { values, maxError } });
            }
            const { position, tint } = readLight(volume, model);
            const before = performance.now();
            const hasLight = !same(tint, noLight);
            const radiance = hasLight ? await inference.run(position) : new Float32Array(model.layers[3]);
            if (!current()) { inference.destroy(); return; }
            const data = volume.applyPositions(model.placement.positions.map((p) => new Vec3(p[0], p[1], p[2])));
            const next: ActiveModel = {
                model, data, inference, lastPosition: hasLight ? position : null, lastTint: noLight, radiance,
                coefficients: new Float32Array(radiance.length),
            };
            const latest = readLight(volume, model);
            if (hasLight && same(latest.position, position)) publish(next, latest.tint);
            active?.inference.destroy();
            active = next;
            if (fresh && key) {
                try {
                    await writeModel(key, model, placement);
                } catch (error) {
                    if (current()) change({ cacheNotice: String(error) });
                }
            }
            if (!current()) return;
            change({
                model, phase: 'ready', activationMs: performance.now() - activationStarted,
                totalMs: performance.now() - started,
                inference: hasLight ? { position, milliseconds: performance.now() - before } : undefined,
            });
        } catch (error) {
            inference.destroy();
            throw error;
        }

    }

    return {
        get state () { return state; },
        async start (force = false) {
            if (disposed) return;
            const id = ++generation;
            cancelTraining?.();
            try {
                await pending;
                if (id === generation && !disposed) await prepare(id, force);
            } catch (error) {
                if (!disposed && id === generation) {
                    change({ phase: 'error', error: error instanceof Error ? error.message : String(error) });
                }
            }
        },
        update () {
            if (disposed || !active || state.phase !== 'ready') return;
            const current = active;
            const { position, tint } = readLight(volume, current.model);
            if (same(tint, noLight)) {
                if (!same(current.lastTint, noLight)) publish(current, noLight);
                return;
            }
            if (pending) return;
            if (current.lastPosition && same(position, current.lastPosition)) {
                if (!same(tint, current.lastTint)) publish(current, tint);
                return;
            }
            const start = performance.now();
            pending = current.inference.run(position).then((radiance) => {
                if (disposed || current !== active) return;
                current.radiance = radiance;
                current.lastPosition = position;
                const latest = readLight(volume, current.model);
                // While moving inside, use completed predictions. Once the source
                // has been turned off, an older position cannot relight the field.
                if (same(latest.position, position) || !same(current.lastTint, noLight)) {
                    publish(current, latest.tint);
                }
                change({ inference: { position, milliseconds: performance.now() - start } });
            }).catch((error) => {
                if (!disposed && current === active) change({ phase: 'error', error: String(error) });
            }).then(() => { pending = null; });
        },
        dispose () {
            disposed = true;
            ++generation;
            cancelTraining?.();
            active?.inference.destroy();
            active = null;
        },
    };
}
