import { createCocosBuffer, createCocosCompute } from '../cocos-webgpu.mjs';
import { normalizeLight, probeStride, weightCount } from './model-format.mjs';

const groupWidth = 64;

function buildShader(layers) {
    const [, first, second, outputs] = layers;
    const bias1 = first * 3;
    const weight2 = bias1 + first;
    const bias2 = weight2 + first * second;
    const weight3 = bias2 + second;
    const bias3 = weight3 + second * outputs;
    return `
layout(local_size_x = ${groupWidth}) in;
layout(set = 0, binding = 0, std140) uniform Inputs { vec4 light; } inputs;
layout(set = 0, binding = 1, std430) readonly buffer Weights { float data[]; } weights;
layout(set = 0, binding = 2, std430) writeonly buffer Outputs { float data[]; } outputs;
shared float hidden1[${first}];
shared float hidden2[${second}];

void main() {
    uint lane = gl_LocalInvocationID.x;
    if (lane < ${first}u) {
        uint row = lane * 3u;
        vec3 w = vec3(weights.data[row], weights.data[row+1u], weights.data[row+2u]);
        hidden1[lane] = tanh(dot(w, inputs.light.xyz) + weights.data[${bias1}u + lane]);
    }
    barrier();

    if (lane < ${second}u) {
        uint row = ${weight2}u + lane * ${first}u;
        float value = weights.data[${bias2}u + lane];
        for (uint i = 0u; i < ${first}u; i++) value += weights.data[row+i] * hidden1[i];
        hidden2[lane] = tanh(value);
    }
    barrier();

    uint outputIndex = gl_GlobalInvocationID.x;
    if (outputIndex < ${outputs}u) {
        uint row = ${weight3}u + outputIndex * ${second}u;
        float value = weights.data[${bias3}u + outputIndex];
        for (uint i = 0u; i < ${second}u; i++) value += weights.data[row+i] * hidden2[i];
        outputs.data[outputIndex] = value;
    }
}
`;
}

export function createProbeInference(cocos, artifact) {
    const { gfx, gpu } = cocos;
    const outputs = artifact.probeCount * probeStride;
    const [, first, second] = artifact.layers;
    if (first > groupWidth || second > groupWidth || artifact.layers.at(-1) !== outputs
        || artifact.weights.length !== weightCount(artifact.layers)) {
        throw new Error('场景权重与当前 WebGPU 推理布局不匹配。');
    }
    const usage = gfx.BufferUsageBit;
    const input = createCocosBuffer(cocos, usage.UNIFORM, 16);
    const weights = createCocosBuffer(cocos, usage.STORAGE, artifact.weights.byteLength, artifact.weights);
    const output = createCocosBuffer(cocos, usage.STORAGE | usage.TRANSFER_SRC, outputs * 4);
    const commands = createCocosCompute(cocos, 'game-neural-probes', buildShader(artifact.layers), [
        { buffer: input, uniform: true },
        { buffer: weights },
        { buffer: output, access: gfx.MemoryAccessBit.READ_WRITE },
    ]);
    const readback = gpu.createBuffer({
        label: 'Neural irradiance probe readback',
        size: outputs * 4,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const xyz = new Float32Array(4);
    let active = false;

    return {
        async run(position) {
            if (active) throw new Error('探针推理仍在执行。');
            active = true;
            try {
                xyz.set(normalizeLight(position, artifact.inputCenter, artifact.inputScale));
                input.update(xyz);
                commands.run(Math.ceil(outputs / groupWidth));
                const encoder = gpu.createCommandEncoder();
                encoder.copyBufferToBuffer(output.gpuBuffer.gpuBuffer, 0, readback, 0, outputs * 4);
                gpu.queue.submit([encoder.finish()]);
                await readback.mapAsync(GPUMapMode.READ);
                try {
                    return new Float32Array(new Float32Array(readback.getMappedRange()));
                } finally {
                    readback.unmap();
                }
            } finally {
                active = false;
            }
        },

        destroy() {
            commands.destroy();
            readback.destroy();
            output.destroy();
            weights.destroy();
            input.destroy();
        },
    };
}
