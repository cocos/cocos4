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

import {
    DescriptorType, BufferUsage, Format, MemoryUsage, SampleCount, DynamicStateFlagBit,
    ShaderStageFlagBit, TextureFlags, TextureType, TextureUsage, Type,
    Attribute, ColorAttachment, DepthStencilAttachment,
    UniformBlock, UniformSamplerTexture, DescriptorSetLayoutBinding,
    DrawInfo, UniformInputAttachment, Uniform, BufferUsageBit, MemoryUsageBit,
    TextureBlit, TextureCopy, Filter, FormatInfos,
} from '../base/define';
import { BlendState, DepthStencilState, RasterizerState } from '../base/pipeline-state';
import { WebGLCmdFuncBindStates, WebGLCmdFuncCreateBuffer, WebGLCmdFuncCreateInputAssember,
    WebGLCmdFuncCreateShader, WebGLCmdFuncDestroyBuffer, WebGLCmdFuncDestroyInputAssembler,
    WebGLCmdFuncDestroyShader, WebGLCmdFuncDraw, WebGLCmdFuncUpdateBuffer,
} from './webgl-commands';
import { WebGLDeviceManager } from './webgl-define';
import { WebGLConstants } from '../gl-constants';
import { nextPow2 } from '../../core/math/bits';

function createInt32Array (capacity: number): Int32Array {
    return new Int32Array(capacity);
}

/** @mangle */
export class WebGLIndirectDrawInfos {
    public declare counts: Int32Array;
    public declare offsets: Int32Array;
    public declare instances: Int32Array;
    public drawCount = 0;
    public drawByIndex = false;
    public instancedDraw = false;

    // staging buffer
    public declare byteOffsets: Int32Array;

    private _capacity = 4;

    constructor () {
        this.counts = createInt32Array(this._capacity);
        this.offsets = createInt32Array(this._capacity);
        this.instances  = createInt32Array(this._capacity);
        this.byteOffsets = createInt32Array(this._capacity);
    }

    public clearDraws (): void {
        this.drawCount = 0;
        this.drawByIndex = false;
        this.instancedDraw = false;
    }

    public setDrawInfo (idx: number, info: Readonly<DrawInfo>): void {
        this._ensureCapacity(idx);
        this.drawByIndex = info.indexCount > 0;
        this.instancedDraw = !!info.instanceCount;
        this.drawCount = Math.max(idx + 1, this.drawCount);

        if (this.drawByIndex) {
            this.counts[idx] = info.indexCount;
            this.offsets[idx] = info.firstIndex;
        } else {
            this.counts[idx] = info.vertexCount;
            this.offsets[idx] = info.firstVertex;
        }
        this.instances[idx] = Math.max(1, info.instanceCount);
    }

    private _ensureCapacity (target: number): void {
        if (this._capacity > target) return;
        this._capacity = nextPow2(target);

        const counts = createInt32Array(this._capacity);
        const offsets = createInt32Array(this._capacity);
        const instances = createInt32Array(this._capacity);
        this.byteOffsets = createInt32Array(this._capacity);

        counts.set(this.counts);
        offsets.set(this.offsets);
        instances.set(this.instances);

        this.counts = counts;
        this.offsets = offsets;
        this.instances = instances;
    }
}

/** @mangle */
export interface IWebGLGPUUniformInfo {
    name: string;
    type: Type;
    count: number;
    offset: number;
    view: Float32Array | Int32Array;
    isDirty: boolean;
}

/** @mangle */
export interface IWebGLBindingMapping {
    blockOffsets: number[];
    samplerTextureOffsets: number[];
    flexibleSet: number;
}

/** @mangle */
export interface IWebGLGPUBufferView {
    gpuBuffer: IWebGLGPUBuffer;
    offset: number;
    range: number;
}

export interface IWebGLGPUBuffer {
    /** @mangle */
    usage: BufferUsage;
    /** @mangle */
    memUsage: MemoryUsage;
    /** @mangle */
    size: number;
    /** @mangle */
    stride: number;

    /** @mangle */
    glTarget: GLenum;
    /** @mangle */
    glBuffer: WebGLBuffer | null;

    /** @mangle */
    buffer: ArrayBufferView | null;
    // Should not mangle vf32 since there is a `if ('vf32' in gpuBuffer)` code in webgl-commands.ts
    vf32: Float32Array | null;
    /** @mangle */
    indirects: WebGLIndirectDrawInfos;
}

/** @mangle */
export interface IWebGLGPUTexture {
    type: TextureType;
    format: Format;
    usage: TextureUsage;
    width: number;
    height: number;
    depth: number;
    size: number;
    arrayLayer: number;
    mipLevel: number;
    samples: SampleCount;
    flags: TextureFlags;
    isPowerOf2: boolean;

    glTarget: GLenum;
    glInternalFmt: GLenum;
    glFormat: GLenum;
    glType: GLenum;
    glUsage: GLenum;
    glTexture: WebGLTexture | null;
    glRenderbuffer: WebGLRenderbuffer | null;
    glWrapS: GLenum;
    glWrapT: GLenum;
    glMinFilter: GLenum;
    glMagFilter: GLenum;
    isSwapchainTexture: boolean;
}

/** @mangle */
export interface IWebGLGPURenderPass {
    colorAttachments: ColorAttachment[];
    depthStencilAttachment: DepthStencilAttachment | null;
}

/** @mangle */
export interface IWebGLGPUFramebuffer {
    gpuRenderPass: IWebGLGPURenderPass;
    gpuColorTextures: IWebGLGPUTexture[];
    gpuDepthStencilTexture: IWebGLGPUTexture | null;
    glFramebuffer: WebGLFramebuffer | null;
    isOffscreen: boolean;
    width: number;
    height: number;
    lodLevel: number;
}

/** @mangle */
export interface IWebGLGPUSampler {
    glMinFilter: GLenum;
    glMagFilter: GLenum;
    glWrapS: GLenum;
    glWrapT: GLenum;
    glWrapR: GLenum;
}

/** @mangle */
export interface IWebGLGPUInput {
    binding: number;
    name: string;
    type: Type;
    stride: number;
    count: number;
    size: number;

    glType: GLenum;
    glLoc: GLint;
}

/** @mangle */
export interface IWebGLGPUUniform {
    binding: number;
    name: string;
    type: Type;
    stride: number;
    count: number;
    size: number;
    offset: number;

    glType: GLenum;
    glLoc: WebGLUniformLocation;
    array: Int32Array | Float32Array;
}

/** @mangle */
export interface IWebGLGPUUniformBlock {
    set: number;
    binding: number;
    name: string;
    size: number;
    glUniforms: IWebGLGPUUniform[];
    glActiveUniforms: IWebGLGPUUniform[];
}

/** @mangle */
export interface IWebGLGPUUniformSamplerTexture {
    set: number;
    binding: number;
    name: string;
    type: Type;
    count: number;
    units: number[];
    glUnits: Int32Array;

    glType: GLenum;
    glLoc: WebGLUniformLocation;
}

/** @mangle */
export interface IWebGLGPUShaderStage {
    type: ShaderStageFlagBit;
    source: string;
    glShader: WebGLShader | null;
}

/** @mangle */
export interface IWebGLGPUShader {
    name: string;
    blocks: UniformBlock[];
    samplerTextures: UniformSamplerTexture[];
    subpassInputs: UniformInputAttachment[];

    gpuStages: IWebGLGPUShaderStage[];
    glProgram: WebGLProgram | null;
    glInputs: IWebGLGPUInput[];
    glUniforms: IWebGLGPUUniform[];
    glBlocks: IWebGLGPUUniformBlock[];
    glSamplerTextures: IWebGLGPUUniformSamplerTexture[];
}

/** @mangle */
export interface IWebGLGPUDescriptorSetLayout {
    bindings: DescriptorSetLayoutBinding[];
    dynamicBindings: number[];
    descriptorIndices: number[];
    descriptorCount: number;
}

/** @mangle */
export interface IWebGLGPUPipelineLayout {
    gpuSetLayouts: IWebGLGPUDescriptorSetLayout[];
    dynamicOffsetCount: number;
    dynamicOffsetOffsets: number[];
    dynamicOffsetIndices: number[][];
}

/** @mangle */
export interface IWebGLGPUPipelineState {
    glPrimitive: GLenum;
    gpuShader: IWebGLGPUShader | null;
    gpuPipelineLayout: IWebGLGPUPipelineLayout | null;
    rs: RasterizerState;
    dss: DepthStencilState;
    bs: BlendState;
    dynamicStates: DynamicStateFlagBit[];
    gpuRenderPass: IWebGLGPURenderPass | null;
}

/** @mangle */
export interface IWebGLGPUDescriptor {
    type: DescriptorType;
    gpuBuffer: IWebGLGPUBuffer | IWebGLGPUBufferView | null;
    gpuTexture: IWebGLGPUTexture | null;
    gpuSampler: IWebGLGPUSampler | null;
}

/** @mangle */
export interface IWebGLGPUDescriptorSet {
    gpuDescriptors: IWebGLGPUDescriptor[];
    descriptorIndices: number[];
}

/** @mangle */
export interface IWebGLAttrib {
    name: string;
    glBuffer: WebGLBuffer | null;
    glType: GLenum;
    size: number;
    count: number;
    stride: number;
    componentCount: number;
    isNormalized: boolean;
    isInstanced: boolean;
    offset: number;
}

/** @mangle */
export interface IWebGLGPUInputAssembler {
    attributes: Attribute[];
    gpuVertexBuffers: IWebGLGPUBuffer[];
    gpuIndexBuffer: IWebGLGPUBuffer | null;
    gpuIndirectBuffer: IWebGLGPUBuffer | null;

    glAttribs: IWebGLAttrib[];
    glIndexType: GLenum;
    glVAOs: Map<WebGLProgram, WebGLVertexArrayObjectOES>;
}

/** @mangle */
export class IWebGLBlitManager {
    private _gpuShader: IWebGLGPUShader | null = null;
    private _gpuDescriptorSetLayout: IWebGLGPUDescriptorSetLayout | null = null;
    private _gpuPipelineLayout: IWebGLGPUPipelineLayout | null = null;
    private _gpuPipelineState: IWebGLGPUPipelineState | null = null;

    private _gpuVertexBuffer: IWebGLGPUBuffer | null = null;
    private _gpuInputAssembler: IWebGLGPUInputAssembler | null = null;
    private _gpuPointSampler: IWebGLGPUSampler | null = null;
    private _gpuLinearSampler: IWebGLGPUSampler | null = null;
    private _gpuDescriptorSet: IWebGLGPUDescriptorSet | null = null;
    private _gpuUniformBuffer: IWebGLGPUBuffer | null = null;
    private _drawInfo: DrawInfo | null = null;
    private _glFramebuffer: WebGLFramebuffer | null = null;

    constructor () {
        const device = WebGLDeviceManager.instance;
        const samplerOffset = device.bindingMappingInfo.maxBlockCounts[0];

        this._gpuShader = {
            name: 'Blit Pass',
            blocks: [
                new UniformBlock(
                    0,
                    0,
                    `BlitParams`,
                    [
                        new Uniform(`tilingOffsetSrc`, Type.FLOAT4, 1),
                        new Uniform(`tilingOffsetDst`, Type.FLOAT4, 1),
                    ],
                    1,
                ),
            ],
            samplerTextures: [new UniformSamplerTexture(0, samplerOffset, 'textureSrc', Type.SAMPLER2D, 1)],
            subpassInputs: [],
            gpuStages: [
                {
                    type: ShaderStageFlagBit.VERTEX,
                    source: `
precision mediump float;
attribute vec2 a_position;
attribute vec2 a_texCoord;
uniform vec4 tilingOffsetSrc;
uniform vec4 tilingOffsetDst;
varying vec2 v_texCoord;
void main() {
    v_texCoord = a_texCoord * tilingOffsetSrc.xy + tilingOffsetSrc.zw;
    gl_Position = vec4((a_position + 1.0) * tilingOffsetDst.xy - 1.0 + tilingOffsetDst.zw * 2.0, 0, 1);
}`,
                    glShader: null },
                {
                    type: ShaderStageFlagBit.FRAGMENT,
                    source: `
precision mediump float;
uniform sampler2D textureSrc;
varying vec2 v_texCoord;
void main() {
    gl_FragColor = texture2D(textureSrc, v_texCoord);
}`,
                    glShader: null },

            ],
            glProgram: null,
            glInputs: [],
            glUniforms: [],
            glBlocks: [],
            glSamplerTextures: [],
        };
        WebGLCmdFuncCreateShader(WebGLDeviceManager.instance, this._gpuShader);

        this._gpuDescriptorSetLayout = {
            bindings: [
                new DescriptorSetLayoutBinding(0, DescriptorType.UNIFORM_BUFFER, 1, ShaderStageFlagBit.VERTEX),
                new DescriptorSetLayoutBinding(samplerOffset, DescriptorType.SAMPLER_TEXTURE, 1, ShaderStageFlagBit.FRAGMENT),
            ],
            dynamicBindings: [],
            descriptorIndices: [],
            descriptorCount: samplerOffset + 1,
        };
        for (let i = 0; i < samplerOffset; i++) {
            this._gpuDescriptorSetLayout.descriptorIndices[i] = 0;
        }
        this._gpuDescriptorSetLayout.descriptorIndices.push(1);

        this._gpuPipelineLayout = {
            gpuSetLayouts: [this._gpuDescriptorSetLayout],
            dynamicOffsetCount: 0,
            dynamicOffsetOffsets: [0],
            dynamicOffsetIndices: [[]],
        };

        this._gpuPipelineState = {
            glPrimitive: WebGLConstants.TRIANGLE_STRIP,
            gpuShader: this._gpuShader,
            gpuPipelineLayout: this._gpuPipelineLayout,
            // 拷贝不应继承上一批绘制的剔除、混合或颜色写入掩码。
            rs: new RasterizerState(),
            dss: new DepthStencilState(false, false),
            bs: new BlendState(),
            dynamicStates: [],
            gpuRenderPass: null,
        };

        this._gpuVertexBuffer = {
            usage: BufferUsageBit.VERTEX,
            memUsage: MemoryUsageBit.DEVICE,
            size: 16 * Float32Array.BYTES_PER_ELEMENT,
            stride: 4 * Float32Array.BYTES_PER_ELEMENT,
            buffer: null,
            vf32: null,
            indirects: new WebGLIndirectDrawInfos(),
            glTarget: 0,
            glBuffer: null,
        };
        WebGLCmdFuncCreateBuffer(WebGLDeviceManager.instance, this._gpuVertexBuffer);
        WebGLDeviceManager.instance.memoryStatus.bufferSize += this._gpuVertexBuffer.size;
        const data = new Float32Array(
            [-1.0, -1.0, 0.0, 0.0,
                1.0, -1.0, 1.0, 0.0,
                -1.0, 1.0, 0.0, 1.0,
                1.0, 1.0, 1.0, 1.0],
        );
        WebGLCmdFuncUpdateBuffer(WebGLDeviceManager.instance, this._gpuVertexBuffer, data.buffer, 0, data.byteLength);

        this._gpuInputAssembler = {
            attributes: [new Attribute(`a_position`, Format.RG32F), new Attribute(`a_texCoord`, Format.RG32F)],
            gpuVertexBuffers: [this._gpuVertexBuffer],
            gpuIndexBuffer: null,
            gpuIndirectBuffer: null,

            glAttribs: [],
            glIndexType: 0,
            glVAOs: new Map<WebGLProgram, WebGLVertexArrayObject>(),
        };
        WebGLCmdFuncCreateInputAssember(WebGLDeviceManager.instance, this._gpuInputAssembler);

        this._gpuPointSampler = {
            glMinFilter: 0x2600, // WebGLRenderingContext.NEAREST
            glMagFilter: 0x2600, // WebGLRenderingContext.NEAREST
            glWrapS: 0x2901, // WebGLRenderingContext.REPEAT,
            glWrapT: 0x2901, // WebGLRenderingContext.REPEAT,
            glWrapR: 0x2901, // WebGLRenderingContext.REPEAT,
        };

        this._gpuLinearSampler = {
            glMinFilter: 0x2601, // WebGLRenderingContext.LINEAR;
            glMagFilter: 0x2601, // WebGLRenderingContext.LINEAR;
            glWrapS: 0x2901, // WebGLRenderingContext.REPEAT,
            glWrapT: 0x2901, // WebGLRenderingContext.REPEAT,
            glWrapR: 0x2901, // WebGLRenderingContext.REPEAT,
        };

        const uniformBuffer = new Float32Array(8);
        this._gpuUniformBuffer = {
            usage: BufferUsageBit.UNIFORM,
            memUsage: MemoryUsageBit.DEVICE,
            size: uniformBuffer.byteLength,
            stride: uniformBuffer.byteLength,
            buffer: uniformBuffer,
            vf32: null,
            indirects: new WebGLIndirectDrawInfos(),
            glTarget: 0,
            glBuffer: null,
        };
        WebGLCmdFuncCreateBuffer(WebGLDeviceManager.instance, this._gpuUniformBuffer);
        WebGLDeviceManager.instance.memoryStatus.bufferSize += this._gpuUniformBuffer.size;

        this._gpuDescriptorSet = {
            gpuDescriptors: [
                { type: DescriptorType.UNIFORM_BUFFER, gpuBuffer: this._gpuUniformBuffer, gpuTexture: null, gpuSampler: null },
                { type: DescriptorType.SAMPLER_TEXTURE, gpuBuffer: null, gpuTexture: null, gpuSampler: null }],
            descriptorIndices: this._gpuDescriptorSetLayout.descriptorIndices,
        };

        this._drawInfo = new DrawInfo(4, 0, 0, 0, 0, 0, 0);
        this._glFramebuffer = WebGLDeviceManager.instance.gl.createFramebuffer();
    }

    public destroy (): void {
        if (this._glFramebuffer) {
            WebGLDeviceManager.instance.gl.deleteFramebuffer(this._glFramebuffer);
            this._glFramebuffer = null;
        }
        if (this._gpuVertexBuffer) {
            WebGLDeviceManager.instance.memoryStatus.bufferSize -= this._gpuVertexBuffer.size;
            WebGLCmdFuncDestroyBuffer(WebGLDeviceManager.instance, this._gpuVertexBuffer);
        }
        if (this._gpuUniformBuffer) {
            WebGLDeviceManager.instance.memoryStatus.bufferSize -= this._gpuUniformBuffer.size;
            WebGLCmdFuncDestroyBuffer(WebGLDeviceManager.instance, this._gpuUniformBuffer);
        }
        if (this._gpuShader) {
            WebGLCmdFuncDestroyShader(WebGLDeviceManager.instance, this._gpuShader);
        }
        if (this._gpuInputAssembler) {
            WebGLCmdFuncDestroyInputAssembler(WebGLDeviceManager.instance, this._gpuInputAssembler);
        }
    }

    public draw (
        gpuTextureSrc: IWebGLGPUTexture,
        gpuTextureDst: IWebGLGPUTexture,
        regions: readonly TextureBlit[] | readonly TextureCopy[],
        filter: Filter,
    ): boolean {
        if (!regions.length || !this._glFramebuffer || !this._gpuShader?.glProgram || !this._gpuDescriptorSet) return false;
        const device = WebGLDeviceManager.instance;
        const { gl, stateCache } = device;
        const origFramebuffer = stateCache.glFramebuffer;
        const viewport = stateCache.viewport;
        const scissor = stateCache.scissorRect;
        try {
            gl.viewport(0, 0, gpuTextureDst.width, gpuTextureDst.height);
            gl.scissor(0, 0, gpuTextureDst.width, gpuTextureDst.height);
            return this._draw(gpuTextureSrc, gpuTextureDst, regions, filter);
        } finally {
            this._gpuDescriptorSet.gpuDescriptors[1].gpuTexture = null;
            try {
                if (regions[0] instanceof TextureCopy && stateCache.glFramebuffer === this._glFramebuffer) {
                    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
                }
            } finally {
                if (stateCache.glFramebuffer !== origFramebuffer) {
                    gl.bindFramebuffer(WebGLConstants.FRAMEBUFFER, origFramebuffer);
                    stateCache.glFramebuffer = origFramebuffer;
                }
                gl.viewport(viewport.left, viewport.top, viewport.width, viewport.height);
                gl.scissor(scissor.x, scissor.y, scissor.width, scissor.height);
            }
        }
    }

    private _draw (
        gpuTextureSrc: IWebGLGPUTexture,
        gpuTextureDst: IWebGLGPUTexture,
        regions: readonly (TextureBlit | TextureCopy)[],
        filter: Filter,
    ): boolean {
        const device = WebGLDeviceManager.instance;
        const { gl, stateCache } = device;
        // WebGL 1 绑定状态时直接读取 vf32，无需再复制一次 uniform 数据。
        const uniformBuffer = this._gpuUniformBuffer?.vf32;
        if (!uniformBuffer || !this._gpuPipelineState
            || !this._gpuInputAssembler || !this._gpuDescriptorSet || !this._drawInfo) {
            return false;
        }

        const descriptor = this._gpuDescriptorSet.gpuDescriptors[1];
        descriptor.gpuTexture = gpuTextureSrc;
        descriptor.gpuSampler = filter === Filter.POINT ? this._gpuPointSampler : this._gpuLinearSampler;

        const formatInfo = FormatInfos[gpuTextureDst.format];
        let attachment: number = WebGLConstants.COLOR_ATTACHMENT0;
        if (formatInfo.hasStencil) {
            attachment = WebGLConstants.DEPTH_STENCIL_ATTACHMENT;
        } else if (formatInfo.hasDepth) {
            attachment = WebGLConstants.DEPTH_ATTACHMENT;
        }

        // 同尺寸的区域复制只使用第 0 级，按传入顺序绘制即可。
        const sorted = regions[0] instanceof TextureCopy ? regions : regions.slice().sort((a, b) => a.srcSubres.mipLevel - b.srcSubres.mipLevel);

        if (stateCache.glFramebuffer !== this._glFramebuffer) {
            gl.bindFramebuffer(WebGLConstants.FRAMEBUFFER, this._glFramebuffer);
            stateCache.glFramebuffer = this._glFramebuffer;
        }

        let mipLevel = regions[0].dstSubres.mipLevel;
        if (gpuTextureDst.glTexture) {
            gl.framebufferTexture2D(WebGLConstants.FRAMEBUFFER, attachment, gpuTextureDst.glTarget, gpuTextureDst.glTexture, mipLevel);
        } else {
            gl.framebufferRenderbuffer(WebGLConstants.FRAMEBUFFER, attachment, WebGLConstants.RENDERBUFFER, gpuTextureDst.glRenderbuffer);
        }

        for (let i = 0; i < sorted.length; ++i) {
            const region = sorted[i];

            if (gpuTextureSrc.glTexture && mipLevel !== region.srcSubres.mipLevel) {
                mipLevel = region.srcSubres.mipLevel;
                gl.framebufferTexture2D(WebGLConstants.FRAMEBUFFER, attachment, gpuTextureDst.glTarget, gpuTextureDst.glTexture, mipLevel);
            }

            const srcWidth = gpuTextureSrc.width;
            const srcHeight = gpuTextureSrc.height;
            const dstWidth = gpuTextureDst.width;
            const dstHeight = gpuTextureDst.height;

            const srcExtent = region instanceof TextureCopy ? region.extent : region.srcExtent;
            const dstExtent = region instanceof TextureCopy ? region.extent : region.dstExtent;
            uniformBuffer[0] = srcExtent.width / srcWidth;
            uniformBuffer[1] = srcExtent.height / srcHeight;
            uniformBuffer[2] = region.srcOffset.x / srcWidth;
            uniformBuffer[3] = region.srcOffset.y / srcHeight;
            uniformBuffer[4] = dstExtent.width / dstWidth;
            uniformBuffer[5] = dstExtent.height / dstHeight;
            uniformBuffer[6] = region.dstOffset.x / dstWidth;
            uniformBuffer[7] = region.dstOffset.y / dstHeight;

            WebGLCmdFuncBindStates(device, this._gpuPipelineState, this._gpuInputAssembler, [this._gpuDescriptorSet], [], null!);
            WebGLCmdFuncDraw(device, this._drawInfo);
        }

        return true;
    }
}
