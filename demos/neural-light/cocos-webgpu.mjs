/** Initialize the real Cocos GFX WebGPU backend without starting a Creator game scene. */
export async function createCocosWebGPU(canvas) {
    if (!navigator.gpu) {
        throw new Error('WebGPU is unavailable. Open the demo on localhost or HTTPS in a WebGPU browser.');
    }

    const { gfx, WebGPUDevice } = await import('./dist/engine/cc.js');
    const device = new WebGPUDevice();
    gfx.Device.canvas = canvas;
    const mapping = new gfx.BindingMappingInfo();
    mapping.maxBlockCounts[0] = 1;
    mapping.maxBufferCounts[0] = 8;
    if (!await device.initialize(new gfx.DeviceInfo(mapping)) || !device.nativeDevice) {
        throw new Error('Cocos could not initialize a WebGPU device.');
    }

    const info = new gfx.SwapchainInfo(0, canvas, gfx.VsyncMode.ON, canvas.width, canvas.height);
    const swapchain = device.createSwapchain(info);
    return {
        gfx,
        device,
        swapchain,
        gpu: device.nativeDevice,
        context: device.context,
        format: device.gpuConfig.format,
    };
}

/** Allocate through Cocos and expose its underlying buffer for the presentation pass. */
export function createCocosBuffer({ gfx, device }, usage, byteLength, source) {
    const buffer = device.createBuffer(new gfx.BufferInfo(usage, gfx.MemoryUsageBit.DEVICE, byteLength));
    if (source) buffer.update(source);
    return buffer;
}

/** Run a GLSL compute kernel through the standard Cocos shader and command-buffer path. */
export function createCocosCompute({ gfx, device }, name, glsl, resources) {
    const stage = gfx.ShaderStageFlagBit.COMPUTE;
    const bindings = resources.map(({ access, uniform }, binding) => new gfx.DescriptorSetLayoutBinding(
        binding,
        uniform ? gfx.DescriptorType.UNIFORM_BUFFER : gfx.DescriptorType.STORAGE_BUFFER,
        1,
        stage,
        access ?? gfx.MemoryAccessBit.READ_ONLY,
    ));
    const layout = device.createDescriptorSetLayout(new gfx.DescriptorSetLayoutInfo(bindings));
    const descriptorSet = device.createDescriptorSet(new gfx.DescriptorSetInfo(layout));
    for (const [binding, resource] of resources.entries()) {
        descriptorSet.bindBuffer(binding, resource.buffer);
    }
    descriptorSet.update();

    // Cocos currently binds three descriptor-set slots for GFX dispatch.
    const { setLayout: spareLayout, descSet: spare } = device.defaultResource;
    const pipelineLayout = device.createPipelineLayout(new gfx.PipelineLayoutInfo([layout, spareLayout, spareLayout]));
    const shader = device.createShader(new gfx.ShaderInfo(name, [new gfx.ShaderStage(stage, glsl)]));
    const info = new gfx.PipelineStateInfo(shader, pipelineLayout);
    info.bindPoint = gfx.PipelineBindPoint.COMPUTE;
    const pipeline = device.createPipelineState(info);
    const commands = device.createCommandBuffer(new gfx.CommandBufferInfo(device.queue));

    return {
        run(x, y = 1, z = 1) {
            commands.begin();
            commands.bindPipelineState(pipeline);
            commands.bindDescriptorSet(0, descriptorSet);
            commands.bindDescriptorSet(1, spare);
            commands.bindDescriptorSet(2, spare);
            commands.dispatch(new gfx.DispatchInfo(x, y, z));
            commands.submitComputePass();
            commands.end();
            device.queue.submit([commands]);
        },
        destroy() {
            commands.destroy();
            pipeline.destroy();
            shader.destroy();
            pipelineLayout.destroy();
            descriptorSet.destroy();
            layout.destroy();
        },
    };
}
