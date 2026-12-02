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

import { deviceManager } from '../../../gfx/device-manager';
import { API } from '../../../gfx/base/define';
import type { ProbeModel, ProbePoint } from './types';

const groupSize = 64;

function computeSource (model: ProbeModel): string {
    const [, first, second, width] = model.layers;
    const secondWeights = first * 4;
    const secondBias = secondWeights + first * second;
    const outputWeights = secondBias + second;
    const outputBias = outputWeights + second * width;

    return `
@group(0) @binding(0) var<uniform> light: vec4f;
@group(0) @binding(1) var<storage, read> weights: array<f32>;
@group(0) @binding(2) var<storage, read_write> output: array<f32>;
var<workgroup> h1: array<f32, ${first}>;
var<workgroup> h2: array<f32, ${second}>;
@compute @workgroup_size(${groupSize})
fn main(@builtin(local_invocation_index) lane: u32, @builtin(global_invocation_id) id: vec3u) {
    if (lane < ${first}u) {
        let start = lane * 3u;
        h1[lane] = tanh(dot(vec3f(weights[start], weights[start + 1u], weights[start + 2u]), light.xyz)
            + weights[${first * 3}u + lane]);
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
        output[id.x] = sum;
    }
}`;
}

export interface ProbeInference {
    run(position: ProbePoint): Promise<Float32Array>;
    destroy(): void;
}

export function createProbeInference (model: ProbeModel): ProbeInference {
    const gfx = deviceManager.gfxDevice;
    const gpu = (gfx as unknown as { nativeDevice?: GPUDevice }).nativeDevice;
    if (gfx.gfxAPI !== API.WEBGPU || !gpu) {
        throw new Error('Neural light probe inference requires Cocos WebGPU.');
    }
    const width = model.layers[3];
    const shader = gpu.createShaderModule({ label: 'Neural probe SH', code: computeSource(model) });
    const pipeline = gpu.createComputePipeline({ label: 'Neural probe SH', layout: 'auto', compute: { module: shader, entryPoint: 'main' } });
    const input = gpu.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const weights = gpu.createBuffer({ size: model.weights.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const output = gpu.createBuffer({ size: width * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const result = gpu.createBuffer({ size: width * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    gpu.queue.writeBuffer(weights, 0, model.weights);
    const bindGroup = gpu.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [input, weights, output].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    const normalized = new Float32Array(4);

    return {
        async run (position) {
            for (let i = 0; i < 3; ++i) normalized[i] = (position[i] - model.inputCenter[i]) / model.inputScale[i];
            gpu.queue.writeBuffer(input, 0, normalized);
            const encoder = gpu.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(Math.ceil(width / groupSize));
            pass.end();
            encoder.copyBufferToBuffer(output, 0, result, 0, width * 4);
            gpu.queue.submit([encoder.finish()]);
            await result.mapAsync(GPUMapMode.READ);
            try {
                return new Float32Array(result.getMappedRange().slice(0));
            } finally {
                result.unmap();
            }
        },
        destroy () {
            input.destroy();
            weights.destroy();
            output.destroy();
            result.destroy();
        },
    };
}
