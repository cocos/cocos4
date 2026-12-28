import { ForwardPipeline } from '../../cocos/rendering/forward/forward-pipeline';
import { WebGPUBuffer } from '../../cocos/gfx/webgpu/webgpu-buffer';
import { WebGPUInputAssembler } from '../../cocos/gfx/webgpu/webgpu-input-assembler';

// Keep the engine's buffer alignment, index type selection and draw count computation.
jest.mock('../../cocos/gfx/webgpu/define', () => ({
    WebGPUDeviceManager: { instance: { memoryStatus: { bufferSize: 0 } } },
}));
jest.mock('../../cocos/gfx/webgpu/webgpu-commands', () => ({
    WebGPUCmdFuncCreateBuffer: jest.fn(),
    WebGPUCmdFuncCreateInputAssember: jest.fn(),
}));

it('uploads six aligned uint16 indices for the legacy WebGPU copy quad', () => {
    const pipe: any = new ForwardPipeline();
    pipe._device = {
        createBuffer (info) {
            const buffer = new WebGPUBuffer();
            buffer.initialize(info);
            buffer.update = jest.fn();
            return buffer;
        },
        createInputAssembler (info) {
            const ia = new WebGPUInputAssembler();
            ia.initialize(info);
            return ia;
        },
    };
    const { quadIB, quadIA } = pipe._createQuadInputAssembler();
    expect(quadIB.stride).toBe(2);
    expect(quadIB.size).toBe(12);
    expect(quadIB.update).toHaveBeenCalledWith(new Uint16Array([0, 1, 2, 1, 3, 2]));
    expect(quadIA.gpuInputAssembler.gpuIndexType).toBe('uint16');
    expect(quadIA.drawInfo.indexCount).toBe(6);
});
