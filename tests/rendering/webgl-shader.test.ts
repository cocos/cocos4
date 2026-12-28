import { ShaderInfo, ShaderStage, ShaderStageFlagBit, Type, Uniform, UniformBlock, UniformInputAttachment, UniformSamplerTexture } from '../../cocos/gfx';
import { WebGLConstants as GL } from '../../cocos/gfx/gl-constants';
import { bindGLSamplers } from '../../cocos/gfx/gl-shader';
import { WebGLDeviceManager } from '../../cocos/gfx/webgl/webgl-define';
import { WebGLShader } from '../../cocos/gfx/webgl/webgl-shader';
import { WebGL2DeviceManager } from '../../cocos/gfx/webgl2/webgl2-define';
import { WebGL2Shader } from '../../cocos/gfx/webgl2/webgl2-shader';

afterEach(() => { jest.restoreAllMocks(); });

function createShader (webgl2: boolean, immediate = false) {
    const previous = {};
    const program = {};
    const cache = { glProgram: previous, texUnitCacheMap: { cached: 3 } };
    const gl = {
        createShader: () => ({}), compileShader: jest.fn(), shaderSource: jest.fn(), getShaderParameter: () => true,
        createProgram: () => program, linkProgram: jest.fn(), attachShader: jest.fn(), detachShader: jest.fn(),
        deleteShader: jest.fn(), deleteProgram: jest.fn(), useProgram: jest.fn(),
        getProgramParameter: (_, key) => (key === GL.LINK_STATUS || key === GL.ACTIVE_ATTRIBUTES ? 1 : 0),
        getActiveAttrib: () => ({ name: 'position[0]' }), getAttribLocation: jest.fn(() => 2),
        getUniformLocation: (_, name) => {
            if (name === 'inactive') return webgl2 ? { id: -1 } : -1;
            return webgl2 ? { id: 0 } : 0;
        },
        uniform1iv: jest.fn(),
    };
    const bindingMappings = { flexibleSet: 1, samplerTextureOffsets: [0, 0], blockOffsets: [0, 0] };
    const driver = {
        gl, stateCache: cache, getStateCache: () => cache, capabilities: { maxTextureUnits: 4 }, bindingMappings,
        extensions: { destroyShadersImmediately: immediate, isLocationActive: (loc) => loc !== -1 },
    };
    if (webgl2) jest.spyOn(WebGL2DeviceManager, 'instance', 'get').mockReturnValue(driver as any);
    else jest.spyOn(WebGLDeviceManager, 'instance', 'get').mockReturnValue(driver as any);
    const info = new ShaderInfo('test', [
        new ShaderStage(ShaderStageFlagBit.VERTEX, 'vert'),
        new ShaderStage(ShaderStageFlagBit.FRAGMENT, 'frag'),
    ]);
    const shader = webgl2 ? new WebGL2Shader() : new WebGLShader();
    return { shader, info, gl, program, previous, cache, bindingMappings };
}

describe.each([false, true])('GL program (WebGL2=%s)', (webgl2) => {
    it.each([0.5, -1, NaN])('rejects invalid sampler counts (%s) before reserving units', (count) => {
        const { shader, info, gl, cache } = createShader(webgl2);
        info.samplerTextures = [new UniformSamplerTexture(0, 0, 'invalid', Type.SAMPLER2D, count)];
        shader.initialize(info);
        expect(shader.ensureCompiled()).toBe(false);
        expect(gl.uniform1iv).not.toHaveBeenCalled();
        expect(cache.texUnitCacheMap).toEqual({ cached: 3 });
        shader.destroy();
    });

    it('rejects overflowing active sampler arrays without leaking units or publishing a partial program', () => {
        const { shader, info, gl, cache, previous } = createShader(webgl2);
        info.samplerTextures = [
            new UniformSamplerTexture(0, 0, 'array', Type.SAMPLER2D, 4),
            new UniformSamplerTexture(0, 1, 'extra', Type.SAMPLER2D, 1),
        ];
        shader.initialize(info);
        expect(shader.ensureCompiled()).toBe(false);
        expect(shader.ensureCompiled()).toBe(false);
        expect(gl.uniform1iv).toHaveBeenCalledTimes(1);
        expect(gl.useProgram).toHaveBeenLastCalledWith(previous);
        expect(gl.deleteProgram).toHaveBeenCalledTimes(1);
        expect(gl.deleteShader).toHaveBeenCalledTimes(2);
        expect(cache.texUnitCacheMap).toEqual({ cached: 3 });
        info.samplerTextures.pop();
        shader.initialize(info);
        expect(shader.ensureCompiled()).toBe(true);
        shader.destroy();
    });

    it.each(['source', 'reflection', 'upload'])('rolls back a thrown %s error before retrying', (failure) => {
        const { shader, info, gl, previous } = createShader(webgl2);
        info.subpassInputs = [new UniformInputAttachment(0, 0, 'input', 1)];
        shader.initialize(info);
        const fail = (): never => { throw new Error('driver failure'); };
        if (failure === 'source') gl.shaderSource.mockImplementationOnce(() => {}).mockImplementationOnce(fail);
        if (failure === 'reflection') gl.getAttribLocation.mockImplementationOnce(fail);
        if (failure === 'upload') gl.uniform1iv.mockImplementationOnce(fail);
        expect(() => shader.ensureCompiled()).toThrow('driver failure');
        expect(gl.deleteShader).toHaveBeenCalledTimes(2);
        expect(gl.deleteProgram).toHaveBeenCalledTimes(failure === 'source' ? 0 : 1);
        if (failure === 'upload') expect(gl.useProgram).toHaveBeenLastCalledWith(previous);
        expect(shader.ensureCompiled()).toBe(true);
        expect(shader.gpuShader.glSamplerTextures).toHaveLength(1);
        expect(shader.gpuShader.glInputs).toHaveLength(1);
        expect(gl.uniform1iv).toHaveBeenCalledTimes(failure === 'upload' ? 2 : 1);
        shader.destroy();
        expect(gl.deleteShader).toHaveBeenCalledTimes(4);
    });

    it.each([false, true])('links once and releases stages exactly once (immediate=%s)', (immediate) => {
        const { shader, info, gl, program, previous, cache } = createShader(webgl2, immediate);
        info.samplerTextures = [
            new UniformSamplerTexture(0, 0, 'inactive', Type.SAMPLER2D, 2),
            new UniformSamplerTexture(0, 2, 'array', Type.SAMPLER2D, 2),
            new UniformSamplerTexture(0, 3, 'cached', Type.SAMPLER_CUBE, 1),
        ];
        info.subpassInputs = [new UniformInputAttachment(0, 4, 'input', 1)];
        shader.initialize(info);
        expect(shader.ensureCompiled()).toBe(true);
        expect(shader.gpuShader.glInputs).toEqual([{ name: 'position', glLoc: 2 }]);
        expect(gl.getAttribLocation).toHaveBeenCalledWith(program, 'position');
        expect(gl.shaderSource.mock.calls.map((call) => call[1])).toEqual(webgl2 ? ['#version 300 es\nvert', '#version 300 es\nfrag'] : ['vert', 'frag']);
        expect(gl.linkProgram).toHaveBeenCalledTimes(1);
        expect(gl.deleteShader).toHaveBeenCalledTimes(webgl2 || immediate ? 2 : 0);
        expect(cache.texUnitCacheMap).toEqual({ inactive: 0, array: 3, cached: 3, input: 2 });
        expect(gl.uniform1iv.mock.calls.map((call) => Array.from(call[1]))).toEqual([[3, 0], [1], [2]]);
        expect(gl.useProgram.mock.calls).toEqual([[program], [previous]]);
        expect(info.samplerTextures).toHaveLength(3);
        shader.destroy();
        expect(gl.deleteShader).toHaveBeenCalledTimes(2);
        expect(gl.detachShader).toHaveBeenCalledTimes(2);
        expect(gl.deleteProgram).toHaveBeenCalledWith(program);
        expect(shader.ensureCompiled()).toBe(false);
    });
});

it('uses flattened bindings for imported effects and restores the previous program on upload failure', () => {
    const { shader, info, gl, cache, bindingMappings, previous } = createShader(true);
    shader.initialize(info);
    const gpu = shader.gpuShader;
    gpu.samplerTextures.push(new UniformSamplerTexture(0, 1, 'color', Type.SAMPLER2D, 1, 7));
    gl.uniform1iv.mockImplementation(() => { throw new Error('upload'); });
    expect(() => bindGLSamplers(gl as any, gpu, cache, bindingMappings, 4, true, () => true)).toThrow('upload');
    expect(gl.uniform1iv).toHaveBeenCalledWith(expect.anything(), new Int32Array([3]));
    expect(cache.texUnitCacheMap).toEqual({ cached: 3 });
    expect(gl.useProgram).toHaveBeenLastCalledWith(previous);
    shader.destroy();
});

it('keeps WebGL 1 matrix and array offsets when an earlier uniform is inactive', () => {
    const { shader, info, gl } = createShader(false);
    info.blocks = [new UniformBlock(0, 0, 'params', [new Uniform('offset', Type.FLOAT3, 2), new Uniform('world', Type.MAT4, 1)], 1)];
    Object.assign(gl, {
        getProgramParameter: (_, key) => (key === GL.LINK_STATUS || key === GL.ACTIVE_UNIFORMS ? 1 : 0),
        getActiveUniform: () => ({ name: 'world', type: GL.FLOAT_MAT4, size: 1 }),
    });
    shader.initialize(info);
    const block = (shader as WebGLShader).gpuShader.glBlocks[0];
    expect(block.size).toBe(88);
    expect(block.glActiveUniforms[0]).toMatchObject({ offset: 6, stride: 64 });
    shader.destroy();
});
