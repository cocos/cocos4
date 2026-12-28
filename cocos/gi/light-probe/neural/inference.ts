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

import { HAS_WEBGPU_PROBE_INFERENCE, JSB } from 'internal:constants';
import { warn } from '../../../core';
import { deviceManager } from '../../../gfx/device-manager';
import { API } from '../../../gfx/base/define';
import { createCPUProbeInference } from './cpu-inference';
import { localTransportFormat } from './local-transport';
import type { ProbeModel, ProbeSpotAperture } from './types';

const groupSize = 64;
export const probeInferenceBatchSize = 64;

function computeSource (model: ProbeModel): string {
    const [inputWidth, first, second, width] = model.layers;
    const firstBias = inputWidth * first;
    const secondWeights = firstBias + first;
    const secondBias = secondWeights + first * second;
    const outputWeights = secondBias + second;
    const outputBias = outputWeights + second * width;

    return `
@group(0) @binding(0) var<storage, read> inputs: array<f32>;
@group(0) @binding(1) var<storage, read> weights: array<f32>;
@group(0) @binding(2) var<storage, read_write> output: array<f32>;
var<workgroup> h1: array<f32, ${first}>;
var<workgroup> h2: array<f32, ${second}>;
@compute @workgroup_size(${groupSize})
fn main(@builtin(local_invocation_index) lane: u32, @builtin(global_invocation_id) id: vec3u) {
    if (lane < ${first}u) {
        let start = lane * ${inputWidth}u;
        var sum = weights[${firstBias}u + lane];
        for (var i = 0u; i < ${inputWidth}u; i++) {
            sum += weights[start + i] * inputs[id.y * ${inputWidth}u + i];
        }
        h1[lane] = tanh(sum);
    }
    workgroupBarrier();
    if (lane < ${second}u) {
        let start = ${secondWeights}u + lane * ${first}u;
        var sum = weights[${secondBias}u + lane];
        for (var i = 0u; i < ${first}u; i++) { sum += weights[start + i] * h1[i]; }
        h2[lane] = tanh(sum);
    }
    workgroupBarrier();
    if (id.x < ${width}u) {
        let start = ${outputWeights}u + id.x * ${second}u;
        var sum = weights[${outputBias}u + id.x];
        for (var i = 0u; i < ${second}u; i++) { sum += weights[start + i] * h2[i]; }
        output[id.y * ${width}u + id.x] = sum;
    }
}`;
}

type ValidateProbeOutput = (values: readonly Float32Array[]) => void;

type SpotApertures = readonly (ProbeSpotAperture | undefined)[];

export interface ProbeInference {
    readonly backend: 'cpu' | 'webgpu';
    /** CPU evaluators can publish before drawing without a microtask round trip. */
    runSync?(inputs: readonly (readonly number[])[], ranges?: readonly (number | undefined)[], apertures?: SpotApertures): Float32Array[];
    run(
        inputs: readonly (readonly number[])[], validate?: ValidateProbeOutput,
        ranges?: readonly (number | undefined)[], apertures?: SpotApertures,
    ): Promise<Float32Array[]>;
    destroy(): void;
}

interface InferenceBuffers {
    capacity: number;
    input: GPUBuffer;
    output: GPUBuffer;
    result: GPUBuffer;
    bindGroup: GPUBindGroup;
    normalized: Float32Array;
    destroy(): void;
}

async function withGPUErrorScopes<T> (gpu: GPUDevice, operation: () => T | Promise<T>): Promise<T> {
    gpu.pushErrorScope('internal');
    gpu.pushErrorScope('out-of-memory');
    gpu.pushErrorScope('validation');
    let result: Promise<T>;
    try {
        result = Promise.resolve(operation());
    } catch (error) {
        result = Promise.reject(error);
    }
    // Close all scopes before yielding. The graphics renderer shares this device.
    const [value, validation, memory, internal] = await Promise.all([
        result, gpu.popErrorScope(), gpu.popErrorScope(), gpu.popErrorScope(),
    ]);
    const error = memory ?? validation ?? internal;
    if (error) throw new Error(error.message);
    return value;
}

export function createProbeInference (model: ProbeModel): ProbeInference {
    // The WebGPU kernel implements only the original dense tanh network.
    if (JSB || !HAS_WEBGPU_PROBE_INFERENCE || model.format === localTransportFormat) return createCPUProbeInference(model);
    const gfx = deviceManager.gfxDevice;
    if (gfx.gfxAPI === API.WEBGL || gfx.gfxAPI === API.WEBGL2) return createCPUProbeInference(model);
    if (gfx.gfxAPI !== API.WEBGPU) throw new Error('Neural light probe inference requires Cocos WebGPU or WebGL.');
    const gpu = (gfx as unknown as { nativeDevice?: GPUDevice | null }).nativeDevice;
    let inference: ProbeInference | undefined;
    let disposed = false;

    return {
        get backend (): ProbeInference['backend'] { return inference?.backend ?? 'webgpu'; },
        async run (inputs, validate): Promise<Float32Array[]> {
            if (disposed) throw new Error('Neural probe inference has been disposed.');
            if (inference?.backend === 'cpu') return inference.run(inputs, validate);
            if (!inputs.length) return [];
            if (inputs.length > probeInferenceBatchSize) throw new RangeError('Neural probe inference batch is too large.');
            const stage = inference ? 'execution' : 'initialization';
            try {
                if (!inference) {
                    if (!gpu) throw new Error('WebGPU device is unavailable for neural probes.');
                    const initialized = await createWebGPUProbeInference(model, gpu);
                    if (disposed) {
                        initialized.destroy();
                        throw new Error('Neural probe inference has been disposed.');
                    }
                    inference = initialized;
                }
                const values = await inference.run(inputs);
                if (values.length !== inputs.length
                    || values.some((output) => output.length !== model.layers[3] || !output.every(Number.isFinite))) {
                    throw new Error('WebGPU returned invalid neural probe coefficients.');
                }
                validate?.(values);
                return values;
            } catch (error) {
                if (disposed) throw error;
                inference?.destroy();
                inference = createCPUProbeInference(model);
                const reason = error instanceof Error ? error.message : String(error);
                warn(`[NeuralProbe] WebGPU inference ${stage} failed for ${model.lightKind ?? 'omni'}; falling back to CPU. ${reason}`);
                return inference.run(inputs, validate);
            }
        },
        destroy (): void {
            disposed = true;
            inference?.destroy();
            inference = undefined;
        },
    };
}

async function createWebGPUProbeInference (model: ProbeModel, gpu: GPUDevice): Promise<ProbeInference> {
    const [inputWidth, , , width] = model.layers;
    const pipeline = await withGPUErrorScopes(gpu, () => {
        const shader = gpu.createShaderModule({ label: 'Neural probe SH', code: computeSource(model) });
        const descriptor: GPUComputePipelineDescriptor = {
            label: 'Neural probe SH', layout: 'auto', compute: { module: shader, entryPoint: 'main' },
        };
        return gpu.createComputePipelineAsync ? gpu.createComputePipelineAsync(descriptor) : gpu.createComputePipeline(descriptor);
    });
    let createdWeights: GPUBuffer | undefined;
    const weights = await withGPUErrorScopes(gpu, () => {
        createdWeights = gpu.createBuffer({
            label: 'Neural probe SH weights', size: model.weights.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        gpu.queue.writeBuffer(createdWeights, 0, model.weights);
        return createdWeights;
    }).catch((error: unknown) => {
        createdWeights?.destroy();
        throw error;
    });
    let buffers: InferenceBuffers | null = null;

    const allocate = (capacity: number): InferenceBuffers => {
        const allocated: GPUBuffer[] = [];
        const allocateBuffer = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
            const buffer = gpu.createBuffer({ label, size, usage });
            allocated.push(buffer);
            return buffer;
        };
        const destroy = (): void => { for (const buffer of allocated) buffer.destroy(); };
        try {
            const input = allocateBuffer('Neural probe SH input', inputWidth * capacity * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
            const output = allocateBuffer('Neural probe SH output', width * capacity * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
            const result = allocateBuffer('Neural probe SH readback', width * capacity * 4, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
            const bindGroup = gpu.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [input, weights, output].map((buffer, binding) => ({ binding, resource: { buffer } })),
            });
            return { capacity, input, output, result, bindGroup, normalized: new Float32Array(inputWidth * capacity), destroy };
        } catch (error) {
            destroy();
            throw error;
        }
    };

    return {
        backend: 'webgpu',
        async run (inputs): Promise<Float32Array[]> {
            const count = inputs.length;
            const byteLength = width * count * 4;
            const result = await withGPUErrorScopes(gpu, () => {
                if (!buffers || buffers.capacity < count) {
                    const next = allocate(count);
                    buffers?.destroy();
                    buffers = next;
                }
                const { input, output, result, bindGroup, normalized } = buffers;
                for (let sample = 0; sample < count; ++sample) {
                    for (let i = 0; i < inputWidth; ++i) {
                        normalized[sample * inputWidth + i] = (inputs[sample][i] - model.inputCenter[i]) / model.inputScale[i];
                    }
                }
                gpu.queue.writeBuffer(input, 0, normalized.subarray(0, inputWidth * count));
                const encoder = gpu.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(pipeline);
                pass.setBindGroup(0, bindGroup);
                pass.dispatchWorkgroups(Math.ceil(width / groupSize), count);
                pass.end();
                encoder.copyBufferToBuffer(output, 0, result, 0, byteLength);
                gpu.queue.submit([encoder.finish()]);
                return result;
            });
            await result.mapAsync(GPUMapMode.READ, 0, byteLength);
            try {
                const values = new Float32Array(result.getMappedRange(0, byteLength).slice(0));
                return Array.from({ length: count }, (_, i) => values.subarray(i * width, (i + 1) * width));
            } finally {
                result.unmap();
            }
        },
        destroy (): void {
            weights.destroy();
            buffers?.destroy();
            buffers = null;
        },
    };
}
