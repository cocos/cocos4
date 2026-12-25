/*
 Copyright (c) 2020-2023 Xiamen Yaji Software Co., Ltd.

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

import { debugID, error, errorID } from '../core/platform/debug';
import { ShaderInfo, ShaderStageFlagBit, Type, UniformBlock, UniformSamplerTexture } from './base/define';
import { Shader } from './base/shader';
import { WebGLConstants } from './gl-constants';

/** @mangle */
interface GLInput {
    name: string;
    glLoc: GLint;
}

/** @mangle */
interface GLSampler {
    set: number;
    binding: number;
    units: Int32Array;
}

/** @mangle */
interface GLStage {
    type: ShaderStageFlagBit;
    source: string;
    glShader: WebGLShader | null;
}

/** @mangle */
export interface GLGPUShader<Block = unknown> {
    name: string;
    blocks: UniformBlock[];
    samplerTextures: UniformSamplerTexture[];
    gpuStages: GLStage[];
    glProgram: WebGLProgram | null;
    glInputs: GLInput[];
    glBlocks: Block[];
    glSamplerTextures: GLSampler[];
}

/** @mangle */
export interface GLBindingMapping {
    blockOffsets: number[];
    samplerTextureOffsets: number[];
    flexibleSet: number;
}

/** @mangle */
interface GLProgramCache {
    glProgram: WebGLProgram | null;
    texUnitCacheMap: Record<string, number>;
}

/** @mangle */
export abstract class GLShader<Block> extends Shader {
    protected _gpuShader: GLGPUShader<Block> | null = null;
    private _compileFailed = false;

    public abstract get gpuShader (): GLGPUShader<Block>;

    public override ensureCompiled (): boolean {
        if (this._compileFailed || !this._gpuShader) return false;
        this._compileFailed = !this.gpuShader.glProgram;
        return !this._compileFailed;
    }

    public initialize (info: Readonly<ShaderInfo>): void {
        this._compileFailed = false;
        this._name = info.name;
        this._stages = info.stages;
        this._attributes = info.attributes;
        this._blocks = info.blocks;
        this._samplers = info.samplers;
        this._gpuShader = {
            name: info.name,
            blocks: info.blocks.slice(),
            samplerTextures: info.samplerTextures.slice(),
            gpuStages: new Array<GLStage>(info.stages.length),
            glProgram: null,
            glInputs: [],
            glBlocks: [],
            glSamplerTextures: [],
        };
        // Emulate subpass inputs once, even if program initialization is retried.
        for (const input of info.subpassInputs) {
            this._gpuShader.samplerTextures.push(new UniformSamplerTexture(input.set, input.binding, input.name, Type.SAMPLER2D, input.count));
        }
        // Keep the object literals contextually typed so ccbuild mangles their fields with the readers.
        for (let i = 0; i < info.stages.length; ++i) {
            const stage = info.stages[i];
            this._gpuShader.gpuStages[i] = { type: stage.stage, source: stage.source, glShader: null };
        }
    }
}

export function releaseShaderStages (gl: WebGLRenderingContext, shader: GLGPUShader): void {
    for (const stage of shader.gpuStages) {
        if (!stage.glShader) continue;
        if (shader.glProgram) gl.detachShader(shader.glProgram, stage.glShader);
        gl.deleteShader(stage.glShader);
        stage.glShader = null;
    }
}

function compileStages (gl: WebGLRenderingContext, shader: GLGPUShader, prefix: string): boolean {
    for (const stage of shader.gpuStages) {
        const vertex = stage.type === ShaderStageFlagBit.VERTEX;
        if (!vertex && stage.type !== ShaderStageFlagBit.FRAGMENT) {
            errorID(16322);
            return false;
        }
        const handle = gl.createShader(vertex ? WebGLConstants.VERTEX_SHADER : WebGLConstants.FRAGMENT_SHADER);
        if (!handle) return false;
        stage.glShader = handle;
        gl.shaderSource(handle, prefix + stage.source);
        gl.compileShader(handle);
        if (!gl.getShaderParameter(handle, WebGLConstants.COMPILE_STATUS)) {
            let line = 1;
            errorID(16323, vertex ? 'VertexShader' : 'FragmentShader', shader.name);
            errorID(16324, stage.source.replace(/^|\n/g, (): string => `\n${line++} `));
            error(gl.getShaderInfoLog(handle));
            return false;
        }
    }
    return true;
}

/** Compilation, reflection and sampler setup must all succeed before the program can be used. */
export function createGLProgram (
    gl: WebGLRenderingContext,
    shader: GLGPUShader,
    prefix: string,
    releaseImmediately: boolean,
    initUniforms: (program: WebGLProgram) => boolean,
): void {
    let ready = false;
    try {
        if (!compileStages(gl, shader, prefix)) return;
        const program = gl.createProgram();
        if (!program) return;
        shader.glProgram = program;
        for (const stage of shader.gpuStages) {
            gl.attachShader(program, stage.glShader!);
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, WebGLConstants.LINK_STATUS)) {
            errorID(16326, shader.name);
            error(gl.getProgramInfoLog(program));
            return;
        }
        // Some WebGL 1 drivers require attached stages for the lifetime of the program.
        if (releaseImmediately) releaseShaderStages(gl, shader);
        debugID(16325, shader.name);
        // The input assembler supplies the format and stride. Only the active name and location are needed here.
        const count = gl.getProgramParameter(program, WebGLConstants.ACTIVE_ATTRIBUTES);
        shader.glInputs.length = 0;
        for (let i = 0; i < count; ++i) {
            const attrib = gl.getActiveAttrib(program, i);
            if (!attrib) continue;
            const bracket = attrib.name.indexOf('[');
            const name = bracket < 0 ? attrib.name : attrib.name.substring(0, bracket);
            const input: GLInput = { name, glLoc: gl.getAttribLocation(program, name) };
            shader.glInputs.push(input);
        }
        ready = initUniforms(program);
    } finally {
        if (!ready) {
            // Deleting the program also detaches any stages attached before a driver exception.
            if (shader.glProgram) gl.deleteProgram(shader.glProgram);
            shader.glProgram = null;
            releaseShaderStages(gl, shader);
            shader.glInputs.length = shader.glBlocks.length = shader.glSamplerTextures.length = 0;
        }
    }
}

/** Share texture unit assignments across programs while respecting backend-specific uniform locations. */
export function bindGLSamplers (
    gl: WebGLRenderingContext,
    shader: GLGPUShader,
    cache: GLProgramCache,
    bindingMappings: GLBindingMapping,
    maxTextureUnits: number,
    enableEffectImport: boolean,
    isLocationActive: (location: WebGLUniformLocation | null) => boolean,
): boolean {
    const { texUnitCacheMap } = cache;
    const program = shader.glProgram!;
    const { samplerTextures, glSamplerTextures } = shader;
    glSamplerTextures.length = 0;
    if (!samplerTextures.length) return true;

    let flexibleSetBaseOffset = 0;
    if (!enableEffectImport) {
        for (const block of shader.blocks) {
            if (block.set === bindingMappings.flexibleSet) ++flexibleSetBaseOffset;
        }
    }

    const used: boolean[] = [];
    const added: string[] = [];
    let remaining = maxTextureUnits;
    let arrayOffset = 0;
    let ready = false;
    try {
        for (const sampler of samplerTextures) {
            const { name, set, binding, count } = sampler;
            // Inactive samplers also reserve a mapping for other variants of this shader.
            let unit = texUnitCacheMap[name];
            if (unit === undefined) {
                unit = sampler.flattened;
                if (!enableEffectImport) {
                    unit = binding + bindingMappings.samplerTextureOffsets[set] + arrayOffset;
                    if (set === bindingMappings.flexibleSet) unit -= flexibleSetBaseOffset;
                    arrayOffset += count - 1;
                }
                unit %= maxTextureUnits;
                texUnitCacheMap[name] = unit;
                added.push(name);
            }

            const location = gl.getUniformLocation(program, name);
            if (!isLocationActive(location)) continue;
            // Only active samplers consume units. Never search a full unit table.
            if (!Number.isInteger(count) || count < 0 || count > remaining
                || !Number.isInteger(unit) || unit < 0 || unit >= maxTextureUnits) {
                error(`Invalid texture unit allocation for ${shader.name}.${name}`);
                return false;
            }
            remaining -= count;
            const units = new Int32Array(count);
            for (let i = 0; i < count; ++i) {
                while (used[unit]) unit = (unit + 1) % maxTextureUnits;
                units[i] = unit;
                used[unit] = true;
            }
            if (!glSamplerTextures.length && cache.glProgram !== program) gl.useProgram(program);
            const active: GLSampler = { set, binding, units };
            glSamplerTextures.push(active);
            gl.uniform1iv(location, units);
        }
        ready = true;
        return true;
    } finally {
        if (!ready) {
            for (let i = 0; i < added.length; ++i) delete texUnitCacheMap[added[i]];
        }
        if (glSamplerTextures.length && cache.glProgram !== program) gl.useProgram(cache.glProgram);
    }
}
