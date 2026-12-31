import {
    Device, PipelineBindPoint, PipelineLayout, PipelineStateInfo, Shader, ShaderInfo, ShaderStage, ShaderStageFlagBit,
} from '../../cocos/gfx';
import * as web from '../../cocos/rendering/custom';
import * as native from '../../cocos/rendering/custom/index.jsb';

function createDevice (): Device {
    return {
        createPipelineState: jest.fn((info: PipelineStateInfo) => ({ shader: info.shader, pipelineLayout: info.pipelineLayout })),
    } as unknown as Device;
}

function shader (stage = ShaderStageFlagBit.COMPUTE): Shader {
    return { stages: [new ShaderStage(stage)] } as Shader;
}

describe('compute program lookup', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('web caches compute pipelines per device, shader and layout without mutating the supplied macros', () => {
        const first = createDevice();
        const second = createDevice();
        const base = shader();
        const noise = shader();
        const macros = Object.freeze({ USE_NOISE: false });
        const getVariant = jest.spyOn(web.programLib, 'getProgramVariant').mockImplementation((_device, _phase, name, defines) => {
            defines.PIPELINE_MACRO = 1;
            return { name, shader: defines.USE_NOISE ? noise : base };
        });
        const info = new ShaderInfo('kernel');
        const layout = { setLayouts: [] } as unknown as PipelineLayout;
        const otherLayout = { setLayouts: [] } as unknown as PipelineLayout;
        const getLayout = jest.spyOn(web.programLib, 'getPipelineLayout').mockReturnValue(layout);
        jest.spyOn(web.programLib, 'getShaderInfo').mockReturnValue(info);

        const initial = web.getComputeProgram(first, 5, 'kernel', macros)!;
        expect(getVariant).toHaveBeenCalledWith(first, 5, 'kernel', { USE_NOISE: false, PIPELINE_MACRO: 1 });
        expect(macros).toEqual({ USE_NOISE: false });
        expect(getLayout).toHaveBeenCalledWith(first, 5, 'kernel');
        expect(first.createPipelineState).toHaveBeenCalledWith(expect.objectContaining({
            shader: base, pipelineLayout: layout, bindPoint: PipelineBindPoint.COMPUTE,
        }));
        expect(initial.setLayouts).toBe(layout.setLayouts);
        expect(initial.shaderInfo).toBe(info);
        expect(web.getComputeProgram(first, 5, 'kernel', macros)).toBe(initial);
        expect(first.createPipelineState).toHaveBeenCalledTimes(1);
        expect(web.getComputeProgram(second, 5, 'kernel', macros)!.pipeline).not.toBe(initial.pipeline);
        expect(second.createPipelineState).toHaveBeenCalledTimes(1);
        expect(web.getComputeProgram(first, 5, 'kernel', { USE_NOISE: true })!.pipeline.shader).toBe(noise);
        getLayout.mockReturnValue(otherLayout);
        const changed = web.getComputeProgram(first, 5, 'kernel', macros)!;
        expect(changed.pipeline).not.toBe(initial.pipeline);
        expect(changed.setLayouts).toBe(otherLayout.setLayouts);
        expect(first.createPipelineState).toHaveBeenCalledTimes(3);
    });

    test('web rejects invalid phases, missing variants, missing layouts and non-compute shaders before creating a PSO', () => {
        const device = createDevice();
        const getVariant = jest.spyOn(web.programLib, 'getProgramVariant').mockReturnValue(null);
        const getLayout = jest.spyOn(web.programLib, 'getPipelineLayout').mockReturnValue(null as unknown as PipelineLayout);
        expect(web.getComputeProgram(device, web.INVALID_ID, 'kernel', {})).toBeNull();
        expect(getVariant).not.toHaveBeenCalled();
        expect(web.getComputeProgram(device, 2, 'kernel', {})).toBeNull();
        getVariant.mockReturnValue({ name: 'graphics', shader: shader(ShaderStageFlagBit.VERTEX) });
        expect(web.getComputeProgram(device, 2, 'graphics', {})).toBeNull();
        getVariant.mockReturnValue({ name: 'missing-layout', shader: shader() });
        expect(web.getComputeProgram(device, 2, 'missing-layout', {})).toBeNull();
        expect(device.createPipelineState).not.toHaveBeenCalled();
        expect(getLayout).toHaveBeenCalledTimes(1);
    });

    test('JSB forwards only the three native arguments and returns remapped bindings', () => {
        const device = createDevice();
        const defines = { USE_NOISE: true };
        const blocks = [{ set: 0, binding: 1 }];
        const buffers = [{ set: 0, binding: 2 }];
        const setLayouts = [{}];
        const pipeline = {
            shader: { blocks, getBuffers: () => buffers },
            getPipelineLayout: () => ({ getSetLayouts: () => setLayouts }),
        };
        const getComputePipelineState = jest.fn()
            .mockReturnValueOnce(pipeline)
            .mockReturnValue(null);
        const runtime = globalThis as typeof globalThis & { nr?: unknown };
        const previous = runtime.nr;
        try {
            runtime.nr = { PipelineStateManager: { getComputePipelineState } };
            expect(native.getComputeProgram(device, native.INVALID_ID, 'kernel', defines)).toBeNull();
            expect(getComputePipelineState).not.toHaveBeenCalled();
            expect(native.getComputeProgram(device, 7, 'kernel', defines)).toEqual({
                pipeline, shaderInfo: { blocks, buffers }, setLayouts,
            });
            expect(getComputePipelineState).toHaveBeenCalledWith(7, 'kernel', defines);
            expect(native.getComputeProgram(device, 7, 'missing', defines)).toBeNull();
            expect(device.createPipelineState).not.toHaveBeenCalled();
        } finally {
            if (previous === undefined) {
                Reflect.deleteProperty(runtime, 'nr');
            } else {
                runtime.nr = previous;
            }
        }
    });
});
