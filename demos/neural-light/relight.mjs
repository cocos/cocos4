import { createCocosWebGPU, createCocosCompute, createCocosBuffer } from './cocos-webgpu.mjs';
import { sceneVertexShader, sceneFragmentShader } from './scene-shader.mjs';

const hiddenWidth = 32;
const patchCount = 15 * 8 * 8;
const outputWidth = patchCount * 3;
const workgroupSize = 64;

const bias1 = hiddenWidth * 3;
const weight2 = bias1 + hiddenWidth;
const bias2 = weight2 + hiddenWidth * hiddenWidth;
const weight3 = bias2 + hiddenWidth;
const bias3 = weight3 + outputWidth * hiddenWidth;
const weightsByteLength = (bias3 + outputWidth) * Float32Array.BYTES_PER_ELEMENT;
const patchByteLength = patchCount * 4 * Float32Array.BYTES_PER_ELEMENT;

const inferenceShader = `
layout(local_size_x = ${workgroupSize}) in;

layout(set = 0, binding = 0, std140) uniform InferenceParams {
    vec4 light;
} inputs;

layout(set = 0, binding = 1, std430) readonly buffer Weights {
    float values[];
} model;

layout(set = 0, binding = 2, std430) writeonly buffer PatchRadiance {
    vec4 values[];
} patches;

shared float hidden1[${hiddenWidth}];
shared float hidden2[${hiddenWidth}];

float decodeRadiance(uint channel) {
    uint base = ${weight3}u + channel * ${hiddenWidth}u;
    float value = model.values[${bias3}u + channel];
    for (uint i = 0u; i < ${hiddenWidth}u; ++i) {
        value += model.values[base + i] * hidden2[i];
    }
    return value;
}

void main() {
    uint lane = gl_LocalInvocationID.x;
    if (lane < ${hiddenWidth}u) {
        vec3 p = inputs.light.xyz - vec3(0.0, 1.0, 0.0);
        uint base = lane * 3u;
        vec3 weights = vec3(model.values[base], model.values[base+1u], model.values[base+2u]);
        hidden1[lane] = tanh(dot(p, weights) + model.values[${bias1}u + lane]);
    }
    barrier();
    if (lane < ${hiddenWidth}u) {
        uint base = ${weight2}u + lane * ${hiddenWidth}u;
        float value = model.values[${bias2}u + lane];
        for (uint i = 0u; i < ${hiddenWidth}u; ++i) {
            value += model.values[base + i] * hidden1[i];
        }
        hidden2[lane] = tanh(value);
    }
    barrier();

    uint patchIndex = gl_GlobalInvocationID.x;
    if (patchIndex < ${patchCount}u) {
        uint channel = patchIndex * 3u;
        patches.values[patchIndex] = vec4(decodeRadiance(channel), decodeRadiance(channel+1u), decodeRadiance(channel+2u), 0.0);
    }
}
`;

export async function loadTrainedModel() {
    const [infoResponse, weightsResponse] = await Promise.all([
        fetch(new URL('./model.json', import.meta.url)),
        fetch(new URL('./model.bin', import.meta.url)),
    ]);
    if (!infoResponse.ok || !weightsResponse.ok) {
        throw new Error('模型元数据或权重加载失败。');
    }
    const info = await infoResponse.json();
    const weights = await weightsResponse.arrayBuffer();
    if (info.format !== 'cornell-radiosity-mlp-f32le-v1'
        || info.layers?.join(',') !== `3,${hiddenWidth},${hiddenWidth},${outputWidth}`
        || info.gridSize !== 8 || info.surfaceCount !== 15
        || weights.byteLength !== weightsByteLength || info.weightsByteLength !== weightsByteLength) {
        throw new Error('模型权重与当前推理 Shader 的格式不匹配。');
    }
    return { info, weights };
}

function createDisplay(cocos, uniforms, patches) {
    const { device, gfx, swapchain } = cocos;
    const { ShaderStageFlagBit, DescriptorType } = gfx;
    const layout = device.createDescriptorSetLayout(new gfx.DescriptorSetLayoutInfo([
        new gfx.DescriptorSetLayoutBinding(0, DescriptorType.UNIFORM_BUFFER, 1, ShaderStageFlagBit.FRAGMENT),
        new gfx.DescriptorSetLayoutBinding(1, DescriptorType.STORAGE_BUFFER, 1, ShaderStageFlagBit.FRAGMENT),
    ]));
    const bindings = device.createDescriptorSet(new gfx.DescriptorSetInfo(layout));
    bindings.bindBuffer(0, uniforms);
    bindings.bindBuffer(1, patches);
    bindings.update();

    // This Cocos WebGPU command-buffer version binds three descriptor sets.
    const { setLayout: spareLayout, descSet: spare } = device.defaultResource;
    const pipelineLayout = device.createPipelineLayout(new gfx.PipelineLayoutInfo([layout, spareLayout, spareLayout]));
    const shader = device.createShader(new gfx.ShaderInfo('neural-light-display', [
        new gfx.ShaderStage(ShaderStageFlagBit.VERTEX, sceneVertexShader),
        new gfx.ShaderStage(ShaderStageFlagBit.FRAGMENT, sceneFragmentShader),
    ]));

    const color = swapchain.colorTexture;
    const renderPass = device.createRenderPass(new gfx.RenderPassInfo([new gfx.ColorAttachment(color.format)]));
    const framebuffer = device.createFramebuffer(new gfx.FramebufferInfo(renderPass, [color]));
    const pipelineInfo = new gfx.PipelineStateInfo(shader, pipelineLayout, renderPass);
    pipelineInfo.rasterizerState.cullMode = gfx.CullMode.NONE;
    const pipeline = device.createPipelineState(pipelineInfo);

    // GFX requires a vertex stream to store the draw count even for a vertex-index triangle.
    const vertices = device.createBuffer(new gfx.BufferInfo(
        gfx.BufferUsageBit.VERTEX, gfx.MemoryUsageBit.DEVICE, 12, 4,
    ));
    const triangle = device.createInputAssembler(new gfx.InputAssemblerInfo([], [vertices]));
    const commands = device.createCommandBuffer(new gfx.CommandBufferInfo(device.queue));
    const clearColor = [new gfx.Color(0.03, 0.03, 0.04, 1)];
    const drawArea = new gfx.Rect();

    return {
        draw(width, height) {
            drawArea.width = width;
            drawArea.height = height;
            commands.begin();
            commands.beginRenderPass(renderPass, framebuffer, drawArea, clearColor, 1, 0);
            commands.bindPipelineState(pipeline);
            commands.bindDescriptorSet(0, bindings);
            commands.bindDescriptorSet(1, spare);
            commands.bindDescriptorSet(2, spare);
            commands.bindInputAssembler(triangle);
            commands.draw(triangle);
            commands.endRenderPass();
            commands.end();
            device.queue.submit([commands]);
            device.present();
        },
    };
}

export async function createRelightRenderer(canvas, model, onGpuError) {
    const cocos = await createCocosWebGPU(canvas);
    const { gpu, gfx, swapchain } = cocos;
    gpu.addEventListener('uncapturederror', (event) => onGpuError(event.error.message));
    gpu.lost.then((loss) => onGpuError(`WebGPU 设备已断开。刷新页面后可重新初始化。 ${loss.message}`));

    gpu.pushErrorScope('validation');
    const input = createCocosBuffer(cocos, gfx.BufferUsageBit.UNIFORM, 16);
    const weights = createCocosBuffer(cocos, gfx.BufferUsageBit.STORAGE, model.weights.byteLength, model.weights);
    const output = createCocosBuffer(cocos, gfx.BufferUsageBit.STORAGE | gfx.BufferUsageBit.TRANSFER_SRC, patchByteLength);
    const displayParams = createCocosBuffer(cocos, gfx.BufferUsageBit.UNIFORM, 48);
    const inference = createCocosCompute(cocos, 'neural-light-inference', inferenceShader, [
        { buffer: input, uniform: true },
        { buffer: weights },
        { buffer: output, access: gfx.MemoryAccessBit.READ_WRITE },
    ]);
    const display = createDisplay(cocos, displayParams, output);
    const validation = await gpu.popErrorScope();
    if (validation) throw validation;

    const inferenceParams = new Float32Array(4);
    const frameParams = new Float32Array(12);
    let modelPosition = [];
    let dispatchCount = 0;

    function infer(position) {
        inferenceParams.set(position);
        input.update(inferenceParams);
        inference.run(Math.ceil(patchCount / workgroupSize));
        modelPosition = [...position];
        dispatchCount++;
    }

    return {
        async drawOnceAndCheck(state) {
            gpu.pushErrorScope('validation');
            this.draw(state);
            const error = await gpu.popErrorScope();
            if (error) throw error;
            await gpu.queue.onSubmittedWorkDone();
        },

        resize(width, height) {
            swapchain.resize(width, height, gfx.SurfaceTransform.IDENTITY);
        },

        draw({ position, radius, color, intensity, mode }) {
            if (position.some((coordinate, axis) => coordinate !== modelPosition[axis])) {
                infer(position);
            }
            frameParams.set(position, 0);
            frameParams[3] = radius;
            frameParams.set(color, 4);
            frameParams[7] = intensity;
            frameParams[8] = canvas.width;
            frameParams[9] = canvas.height;
            frameParams[10] = 1;
            frameParams[11] = mode;
            displayParams.update(frameParams);
            display.draw(canvas.width, canvas.height);
            return dispatchCount;
        },

        // Run only from the diagnostic URL. Wall-clock samples include the
        // submission, GPU queue completion, and browser scheduling overhead.
        async benchmark(state) {
            const inferenceTimes = [];
            const displayTimes = [];
            const frameTimes = [];
            const sampleCount = 24;
            for (let sample = -4; sample < sampleCount; sample++) {
                const angle = sample * 2 * Math.PI / sampleCount;
                const position = [0.64 * Math.cos(angle), 1.5, 0.64 * Math.sin(angle)];
                const start = performance.now();
                infer(position);
                await gpu.queue.onSubmittedWorkDone();
                const afterInference = performance.now();
                this.draw({ ...state, position });
                await gpu.queue.onSubmittedWorkDone();
                const afterDisplay = performance.now();

                const nextPosition = [position[0], position[1] + 0.08, position[2]];
                this.draw({ ...state, position: nextPosition });
                await gpu.queue.onSubmittedWorkDone();
                const afterFrame = performance.now();

                if (sample >= 0) {
                    inferenceTimes.push(afterInference - start);
                    displayTimes.push(afterDisplay - afterInference);
                    frameTimes.push(afterFrame - afterDisplay);
                }
            }
            const summarize = (samples) => {
                samples.sort((a, b) => a - b);
                return {
                    p50: samples[Math.ceil(samples.length * 0.50) - 1],
                    p95: samples[Math.ceil(samples.length * 0.95) - 1],
                };
            };
            return {
                sampleCount,
                inference: summarize(inferenceTimes),
                display: summarize(displayTimes),
                frame: summarize(frameTimes),
            };
        },

        async verifyModel() {
            const staging = gpu.createBuffer({
                size: patchByteLength,
                usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
            });
            let valuesCompared = 0;
            let maxAbsoluteError = 0;
            try {
                for (const sample of model.info.validation) {
                    infer(sample.light);
                    const encoder = gpu.createCommandEncoder({ label: 'Neural-light parity readback' });
                    encoder.copyBufferToBuffer(output.gpuBuffer.gpuBuffer, 0, staging, 0, patchByteLength);
                    gpu.queue.submit([encoder.finish()]);
                    await staging.mapAsync(GPUMapMode.READ);
                    const values = new Float32Array(staging.getMappedRange());
                    for (const patch of sample.patches) {
                        for (const [channel, expected] of patch.rgb.entries()) {
                            const value = values[patch.index * 4 + channel];
                            if (!Number.isFinite(value)) throw new Error('GPU 推理返回了非有限值。');
                            maxAbsoluteError = Math.max(maxAbsoluteError, Math.abs(expected - value));
                            valuesCompared++;
                        }
                    }
                    staging.unmap();
                }
            } finally {
                staging.destroy();
            }
            if (valuesCompared === 0 || maxAbsoluteError > 0.00015) {
                throw new Error(`模型对照失败。比较 ${valuesCompared} 个值，最大绝对误差 ${maxAbsoluteError}。`);
            }
            return { valuesCompared, maxAbsoluteError };
        },
    };
}
