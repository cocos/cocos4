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

import { DEBUG } from 'internal:constants';
import {
    API, Feature, MemoryStatus,
    CommandBufferInfo, BufferInfo, BufferViewInfo, TextureInfo, TextureViewInfo, SamplerInfo, DescriptorSetInfo,
    ShaderInfo, InputAssemblerInfo, RenderPassInfo, FramebufferInfo, DescriptorSetLayoutInfo, PipelineLayoutInfo,
    QueueInfo, BufferTextureCopy, TextureCopy, DeviceInfo, DeviceCaps, GeneralBarrierInfo, TextureBarrierInfo, BufferBarrierInfo,
    SwapchainInfo, BindingMappingInfo, Format, FormatFeature, TextureType, TextureUsageBit,
    TextureFlagBit, Offset, Extent, SampleCount, TextureSubresLayers, TextureUsage, TextureFlags,
} from './define';
import { Buffer } from './buffer';
import { CommandBuffer } from './command-buffer';
import { DescriptorSet } from './descriptor-set';
import { DescriptorSetLayout } from './descriptor-set-layout';
import { PipelineLayout } from './pipeline-layout';
import { Framebuffer } from './framebuffer';
import { InputAssembler } from './input-assembler';
import { PipelineState, PipelineStateInfo } from './pipeline-state';
import { Queue } from './queue';
import { RenderPass } from './render-pass';
import { Sampler } from './states/sampler';
import { Shader } from './shader';
import { Texture } from './texture';
import { GeneralBarrier } from './states/general-barrier';
import { TextureBarrier } from './states/texture-barrier';
import { BufferBarrier } from './states/buffer-barrier';
import { Swapchain } from './swapchain';

interface IWebGLCopyTexture {
    readonly format: Format;
    readonly glTarget: GLenum;
    readonly glTexture: WebGLTexture | null;
}

/**
 * @en GFX Device.
 * @zh GFX 设备。
 */
export abstract class Device {
    constructor () {}

    /**
     * @en Current rendering API.
     * @zh 当前 GFX 使用的渲染 API。
     */
    get gfxAPI (): API {
        return this._gfxAPI;
    }

    /**
     * @en GFX default queue.
     * @zh GFX 默认队列。
     */
    get queue (): Queue {
        return this._queue as Queue;
    }

    /**
     * @en GFX default command buffer.
     * @zh GFX 默认命令缓冲。
     */
    get commandBuffer (): CommandBuffer {
        return this._cmdBuff as CommandBuffer;
    }

    /**
     * @en The current format of the swapchain being used.
     * @zh 当前使用的swapchain的格式。
     */
    get swapchainFormat (): Format {
        return this._swapchainFormat;
    }

    /**
     * @en Renderer description.
     * @zh 渲染器描述。
     */
    get renderer (): string {
        return this._renderer;
    }

    /**
     * @en Vendor description.
     * @zh 厂商描述。
     */
    get vendor (): string {
        return this._vendor;
    }

    /**
     * @en Number of draw calls currently recorded.
     * @zh 绘制调用次数。
     */
    get numDrawCalls (): number {
        return this._numDrawCalls;
    }

    /**
     * @en Number of instances currently recorded.
     * @zh 绘制 Instance 数量。
     */
    get numInstances (): number {
        return this._numInstances;
    }

    /**
     * @en Number of triangles currently recorded.
     * @zh 渲染三角形数量。
     */
    get numTris (): number {
        return this._numTris;
    }

    /**
     * @en Number of compute dispatches currently recorded.
     * @zh 计算调度（dispatch）次数。
     */
    get numDispatches (): number {
        return this._numDispatches;
    }

    /**
     * @en Total memory size currently allocated.
     * @zh 内存状态。
     */
    get memoryStatus (): MemoryStatus {
        return this._memoryStatus;
    }

    /**
     * @en Current device capabilities.
     * @zh 当前设备能力数据。
     */
    get capabilities (): DeviceCaps {
        return this._caps;
    }

    /**
     * @en Current device binding mappings.
     * @zh 当前设备的绑定槽位映射关系。
     */
    get bindingMappingInfo (): BindingMappingInfo {
        return this._bindingMappingInfo;
    }

    /** @mangle */
    protected _gfxAPI = API.UNKNOWN;
    /** @mangle */
    protected _renderer = '';
    /** @mangle */
    protected _vendor = '';
    /** @mangle */
    protected _features = new Array<boolean>(Feature.COUNT);
    /** @mangle */
    protected _formatFeatures = new Array<FormatFeature>(Format.COUNT);
    /** @mangle */
    protected _queue: Queue | null = null;
    /** @mangle */
    protected _cmdBuff: CommandBuffer | null = null;
    /** @mangle */
    protected _numDrawCalls = 0;
    /** @mangle */
    protected _numDispatches = 0;
    /** @mangle */
    protected _numInstances = 0;
    /** @mangle */
    protected _numTris = 0;
    /** @mangle */
    protected _memoryStatus = new MemoryStatus();
    /** @mangle */
    protected _caps = new DeviceCaps();
    /** @mangle */
    protected _bindingMappingInfo: BindingMappingInfo = new BindingMappingInfo();
    /** @mangle */
    protected _samplers = new Map<number, Sampler>();
    /** @mangle */
    protected _generalBarrierss = new Map<number, GeneralBarrier>();
    /** @mangle */
    protected _textureBarriers = new Map<number, TextureBarrier>();
    /** @mangle */
    protected _bufferBarriers = new Map<number, BufferBarrier>();
    /** @mangle */
    protected _swapchainFormat = Format.RGBA8;
    private _textureCopyFramebuffer: WebGLFramebuffer | null = null;

    /** @mangle */
    public static canvas: HTMLCanvasElement; // Hack for WebGL device initialization process

    public abstract initialize (info: Readonly<DeviceInfo>): boolean | Promise<boolean>;

    public abstract destroy (): void;

    /**
     * @en Acquire next swapchain image.
     * @zh 获取下一个交换链缓冲。
     */
    public abstract acquire (swapchains: Readonly<Swapchain[]>): void;

    /**
     * @en Present current swapchain image.
     * @zh 上屏当前交换链缓冲。
     */
    public abstract present (): void;

    /**
     * @en Flush the specified command buffers.
     * @zh 实际录制指定的命令缓冲。
     */
    public abstract flushCommands (cmdBuffs: Readonly<CommandBuffer[]>): void;

    /**
     * @en Create command buffer.
     * @zh 创建命令缓冲。
     * @param info GFX command buffer description info.
     */
    public abstract createCommandBuffer (info: Readonly<CommandBufferInfo>): CommandBuffer;

    /**
     * @en Create swapchain.
     * @zh 创建交换链。
     * @param info GFX swapchain description info.
     */
    public abstract createSwapchain (info: Readonly<SwapchainInfo>): Swapchain;

    /**
     * @en Create buffer.
     * @zh 创建缓冲。
     * @param info GFX buffer description info.
     */
    public abstract createBuffer (info: Readonly<BufferInfo> | BufferViewInfo): Buffer;

    /**
     * @en Create texture.
     * @zh 创建纹理。
     * @param info GFX texture description info.
     */
    public abstract createTexture (info: Readonly<TextureInfo> | TextureViewInfo): Texture;

    /**
     * @en Create descriptor sets.
     * @zh 创建描述符集组。
     * @param info GFX descriptor sets description info.
     */
    public abstract createDescriptorSet (info: Readonly<DescriptorSetInfo>): DescriptorSet;

    /**
     * @en Create shader.
     * @zh 创建着色器。
     * @param info GFX shader description info.
     */
    public abstract createShader (info: Readonly<ShaderInfo>): Shader;

    /**
     * @en Create input assembler.
     * @zh 创建纹理。
     * @param info GFX input assembler description info.
     */
    public abstract createInputAssembler (info: Readonly<InputAssemblerInfo>): InputAssembler;

    /**
     * @en Create render pass.
     * @zh 创建渲染过程。
     * @param info GFX render pass description info.
     */
    public abstract createRenderPass (info: Readonly<RenderPassInfo>): RenderPass;

    /**
     * @en Create frame buffer.
     * @zh 创建帧缓冲。
     * @param info GFX frame buffer description info.
     */
    public abstract createFramebuffer (info: Readonly<FramebufferInfo>): Framebuffer;

    /**
     * @en Create descriptor set layout.
     * @zh 创建描述符集布局。
     * @param info GFX descriptor set layout description info.
     */
    public abstract createDescriptorSetLayout (info: Readonly<DescriptorSetLayoutInfo>): DescriptorSetLayout;

    /**
     * @en Create pipeline layout.
     * @zh 创建管线布局。
     * @param info GFX pipeline layout description info.
     */
    public abstract createPipelineLayout (info: Readonly<PipelineLayoutInfo>): PipelineLayout;

    /**
     * @en Create pipeline state.
     * @zh 创建管线状态。
     * @param info GFX pipeline state description info.
     */
    public abstract createPipelineState (info: Readonly<PipelineStateInfo>): PipelineState;

    /**
     * @en Create queue.
     * @zh 创建队列。
     * @param info GFX queue description info.
     */
    public abstract createQueue (info: Readonly<QueueInfo>): Queue;

    /**
     * @en Create sampler.
     * @zh 创建采样器。
     * @param info GFX sampler description info.
     */
    public abstract getSampler (info: Readonly<SamplerInfo>): Sampler;

    /**
     * @en Get swapchains.
     * @zh 获取交换链列表。
     */
    public abstract getSwapchains (): Readonly<Swapchain[]>;

    /**
     * @en Create global barrier.
     * @zh 创建全局内存屏障。
     * @param info GFX global barrier description info.
     */
    public abstract getGeneralBarrier (info: Readonly<GeneralBarrierInfo>): GeneralBarrier;

    /**
     * @en Create texture barrier.
     * @zh 创建贴图内存屏障。
     * @param info GFX texture barrier description info.
     */
    public abstract getTextureBarrier (info: Readonly<TextureBarrierInfo>): TextureBarrier;

    /**
     * @en Create buffer barrier.
     * @zh 创建buffer内存屏障。
     * @param info GFX buffer barrier description info.
     */
    public abstract getBufferBarrier (info: Readonly<BufferBarrierInfo>): BufferBarrier;

    /**
     * @en Copy buffers to texture.
     * @zh 拷贝缓冲到纹理。
     * @param buffers The buffers to be copied.
     * @param texture The texture to copy to.
     * @param regions The region descriptions.
     */
    public abstract copyBuffersToTexture (buffers: Readonly<ArrayBufferView[]>, texture: Texture, regions: Readonly<BufferTextureCopy[]>): void;

    /**
     * @en Copy texture to buffers
     * @zh 拷贝纹理到缓冲
     * @param texture The texture to be copied.
     * @param buffers The buffer to copy to.
     * @param regions The region descriptions
     */
    public abstract copyTextureToBuffers (texture: Readonly<Texture>, buffers: ArrayBufferView[], regions: Readonly<BufferTextureCopy[]>): void;

    /**
     * @en Copy texture images to texture.
     * @zh 拷贝图像到纹理。
     * @param texImages The texture to be copied.
     * @param texture The texture to copy to.
     * @param regions The region descriptions.
     */
    public abstract copyTexImagesToTexture (texImages: Readonly<TexImageSource[]>, texture: Texture, regions: Readonly<BufferTextureCopy[]>): void;

    /**
     * 尝试直接复制两张 RGBA8 二维纹理第 0 级的区域。返回 false 时由调用者回退到上传图片。
     * @engineInternal
     */
    public copyTextureRegions? (source: Texture, destination: Texture, regions: readonly TextureCopy[]): boolean;

    /**
     * 无法使用直接复制时，以点采样将当前纹理的指定区域写入目标纹理。
     * @engineInternal
     */
    public blitTextureRegions? (source: Texture, destination: Texture, regions: readonly TextureCopy[]): boolean;

    /**
     * 在需要确认写入结果时检查刚提交的一组纹理操作。
     * @engineInternal
     */
    public checkTextureUpload? (): boolean;

    protected _checkTextureUploadGL (
        gl: WebGLRenderingContext | WebGL2RenderingContext,
        unit: { glTexture: WebGLTexture | null },
    ): boolean {
        if ((!gl.getError || gl.getError() === gl.NO_ERROR) && !gl.isContextLost?.()) return true;
        // 绑定本身也可能失败，重传时需要重新绑定目标纹理。
        unit.glTexture = null;
        return false;
    }

    protected _canCopyTextureGL (gl: WebGLRenderingContext, source: IWebGLCopyTexture, destination: IWebGLCopyTexture): boolean {
        return !!source?.glTexture && !!destination?.glTexture && source.glTexture !== destination.glTexture
            && source.format === Format.RGBA8 && destination.format === Format.RGBA8
            && source.glTarget === gl.TEXTURE_2D && destination.glTarget === gl.TEXTURE_2D;
    }

    /** WebGL 1 和 2 共用的区域复制逻辑，帧缓冲绑定点及其原值由后端提供。 */
    protected _copyTextureRegionsGL (
        gl: WebGLRenderingContext | WebGL2RenderingContext,
        target: GLenum,
        previous: WebGLFramebuffer | null,
        unit: { glTexture: WebGLTexture | null },
        source: IWebGLCopyTexture,
        destination: IWebGLCopyTexture,
        regions: readonly TextureCopy[],
    ): boolean {
        if (!this._canCopyTextureGL(gl, source, destination) || !gl.copyTexSubImage2D) return false;
        if (DEBUG && (!gl.checkFramebufferStatus || !gl.getError)) return false;

        try {
            if (!this._textureCopyFramebuffer) {
                this._textureCopyFramebuffer = gl.createFramebuffer();
                if (!this._textureCopyFramebuffer) return false;
            }
            gl.bindFramebuffer(target, this._textureCopyFramebuffer);
            let complete: boolean;
            try {
                gl.framebufferTexture2D(target, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, source.glTexture, 0);
                complete = !DEBUG || gl.checkFramebufferStatus(target) === gl.FRAMEBUFFER_COMPLETE;
                if (complete) {
                    if (unit.glTexture !== destination.glTexture) {
                        gl.bindTexture(gl.TEXTURE_2D, destination.glTexture);
                        unit.glTexture = destination.glTexture;
                    }
                    for (let i = 0; i < regions.length; ++i) {
                        const { srcOffset, dstOffset, extent } = regions[i];
                        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, dstOffset.x, dstOffset.y, srcOffset.x, srcOffset.y, extent.width, extent.height);
                    }
                }
            } finally {
                // 解绑源纹理时即使抛出异常，也要恢复之前的帧缓冲。
                try {
                    gl.framebufferTexture2D(target, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
                } finally {
                    gl.bindFramebuffer(target, previous);
                }
            }
            // 调试版整组只查询一次。帧缓冲不完整时也要取走挂接错误，避免影响回退上传。
            return !DEBUG || (this._checkTextureUploadGL(gl, unit) && complete);
        } catch {
            unit.glTexture = null;
            return false;
        }
    }

    protected _destroyTextureCopyFramebuffer (gl: WebGLRenderingContext | WebGL2RenderingContext): void {
        if (this._textureCopyFramebuffer) {
            gl.deleteFramebuffer(this._textureCopyFramebuffer);
            this._textureCopyFramebuffer = null;
        }
    }

    /**
     * @en Whether the device has specific feature.
     * @zh 是否具备特性。
     * @param feature The GFX feature to be queried.
     */
    public hasFeature (feature: Feature): boolean {
        return this._features[feature];
    }

    /**
     * @en The extent a specific format is supported by the backend.
     * @zh 后端对特定格式的支持程度。
     * @param format The GFX format to be queried.
     */
    public getFormatFeatures (format: Format): FormatFeature {
        return this._formatFeatures[format];
    }

    /**
     * @en Enable automatically barrier deduction GFX inside, no effect on web.
     * @zh 是否开启自动GFX内部barrier推导，web无影响。
     * @param format The GFX format to be queried.
     */
    public enableAutoBarrier (en: boolean): void {
        // noop
    }

    /**
     * @en Get maximum supported sample count.
     * @zh 获取最大可支持的 Samples 参数
     * @param format The GFX texture format.
     * @param usage The GFX texture usage.
     * @param flags The GFX texture create flags.
     */
    public getMaxSampleCount (format: Format, usage: TextureUsage, flags: TextureFlags): SampleCount {
        return SampleCount.X1;
    }
}

/** @mangle */
export class DefaultResource {
    private _texture2D: Texture | null = null;
    private _texture3D: Texture | null = null;
    private _textureCube: Texture | null = null;
    private _texture2DArray: Texture | null = null;

    constructor (device: Device) {
        const capabilities = device.capabilities;
        const bufferSize = 64;
        // create a new buffer and fill it with a white pixel
        const buffer = new Uint8Array(bufferSize);
        buffer.fill(255);
        if (capabilities.maxTextureSize >= 2) {
            this._texture2D = device.createTexture(new TextureInfo(
                TextureType.TEX2D,
                TextureUsageBit.STORAGE | TextureUsageBit.SAMPLED,
                Format.RGBA8,
                2,
                2,
                TextureFlagBit.NONE,
            ));
            const copyRegion = new BufferTextureCopy(0, 0, 0, new Offset(0, 0, 0), new Extent(2, 2, 1));
            device.copyBuffersToTexture([buffer], this._texture2D, [copyRegion]);
        }
        if (capabilities.maxTextureSize >= 2) {
            this._textureCube = device.createTexture(new TextureInfo(
                TextureType.CUBE,
                TextureUsageBit.STORAGE | TextureUsageBit.SAMPLED,
                Format.RGBA8,
                2,
                2,
                TextureFlagBit.NONE,
                6,
            ));
            const copyRegion = new BufferTextureCopy(0, 0, 0, new Offset(0, 0, 0), new Extent(2, 2, 1));
            device.copyBuffersToTexture([buffer], this._textureCube, [copyRegion]);
            copyRegion.texSubres.baseArrayLayer = 1;
            device.copyBuffersToTexture([buffer], this._textureCube, [copyRegion]);
            copyRegion.texSubres.baseArrayLayer = 2;
            device.copyBuffersToTexture([buffer], this._textureCube, [copyRegion]);
            copyRegion.texSubres.baseArrayLayer = 3;
            device.copyBuffersToTexture([buffer], this._textureCube, [copyRegion]);
            copyRegion.texSubres.baseArrayLayer = 4;
            device.copyBuffersToTexture([buffer], this._textureCube, [copyRegion]);
            copyRegion.texSubres.baseArrayLayer = 5;
            device.copyBuffersToTexture([buffer], this._textureCube, [copyRegion]);
        }
        if (capabilities.max3DTextureSize >= 2) {
            this._texture3D = device.createTexture(new TextureInfo(
                TextureType.TEX3D,
                TextureUsageBit.STORAGE | TextureUsageBit.SAMPLED,
                Format.RGBA8,
                2,
                2,
                TextureFlagBit.NONE,
                1,
                1,
                SampleCount.X1,
                2,
            ));
            const copyRegion = new BufferTextureCopy(0, 0, 0, new Offset(0, 0, 0), new Extent(2, 2, 2), new TextureSubresLayers(0, 0, 1));
            device.copyBuffersToTexture([buffer], this._texture3D, [copyRegion]);
        }
        if (capabilities.maxArrayTextureLayers >= 2) {
            this._texture2DArray = device.createTexture(new TextureInfo(
                TextureType.TEX2D_ARRAY,
                TextureUsageBit.STORAGE | TextureUsageBit.SAMPLED,
                Format.RGBA8,
                2,
                2,
                TextureFlagBit.NONE,
                2,
            ));
            const copyRegion = new BufferTextureCopy(0, 0, 0, new Offset(0, 0, 0), new Extent(2, 2, 1), new TextureSubresLayers(0, 0, 1));
            device.copyBuffersToTexture([buffer], this._texture2DArray, [copyRegion]);
            copyRegion.texSubres.baseArrayLayer = 1;
            device.copyBuffersToTexture([buffer], this._texture2DArray, [copyRegion]);
        }
    }

    public getTexture (type: TextureType): Texture | null {
        switch (type) {
        case TextureType.TEX2D: return this._texture2D;
        case TextureType.TEX3D: return this._texture3D;
        case TextureType.CUBE: return this._textureCube;
        case TextureType.TEX2D_ARRAY: return this._texture2DArray;
        default: return null;
        }
    }
}
