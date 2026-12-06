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

import { JSB } from 'internal:constants';
import { deviceManager } from '../../../gfx/device-manager';
import { API } from '../../../gfx/base/define';
import { createCPUProbeInference } from './cpu-inference';
import type { ProbeModel } from './types';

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

export interface ProbeInference {
    readonly backend: 'cpu' | 'webgpu';
    run(inputs: readonly (readonly number[])[]): Promise<Float32Array[]>;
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

export function createProbeInference (model: ProbeModel): ProbeInference {
    if (JSB) return createCPUProbeInference(model);
    const gfx = deviceManager.gfxDevice;
    if (gfx.gfxAPI === API.WEBGL || gfx.gfxAPI === API.WEBGL2) return createCPUProbeInference(model);
    const gpu = (gfx as unknown as { nativeDevice?: GPUDevice }).nativeDevice;
    if (gfx.gfxAPI !== API.WEBGPU || !gpu) {
        throw new Error('Neural light probe inference requires Cocos WebGPU or WebGL.');
    }
    const [inputWidth, , , width] = model.layers;
    const shader = gpu.createShaderModule({ label: 'Neural probe SH', code: computeSource(model) });
    const pipeline = gpu.createComputePipeline({ label: 'Neural probe SH', layout: 'auto', compute: { module: shader, entryPoint: 'main' } });
    const weights = gpu.createBuffer({ size: model.weights.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    gpu.queue.writeBuffer(weights, 0, model.weights);
    let buffers: InferenceBuffers | null = null;

    const allocate = (capacity: number): InferenceBuffers => {
        const input = gpu.createBuffer({ size: inputWidth * capacity * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        const output = gpu.createBuffer({ size: width * capacity * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const result = gpu.createBuffer({ size: width * capacity * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const bindGroup = gpu.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [input, weights, output].map((buffer, binding) => ({ binding, resource: { buffer } })),
        });
        return {
            capacity,
            input,
            output,
            result,
            bindGroup,
            normalized: new Float32Array(inputWidth * capacity),
            destroy (): void { input.destroy(); output.destroy(); result.destroy(); },
        };
    };

    return {
        backend: 'webgpu',
        async run (inputs): Promise<Float32Array[]> {
            const count = inputs.length;
            if (!count) return [];
            if (count > probeInferenceBatchSize) throw new RangeError('Neural probe inference batch is too large.');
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
            const byteLength = width * count * 4;
            encoder.copyBufferToBuffer(output, 0, result, 0, byteLength);
            gpu.queue.submit([encoder.finish()]);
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
