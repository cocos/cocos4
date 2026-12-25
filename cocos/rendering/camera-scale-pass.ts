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

import { Material } from '../asset/assets/material';
import { ClearFlagBit, Color, Format, FormatFeatureBit, Framebuffer, FramebufferInfo, PipelineState, Rect, RenderPass,
    Texture, TextureInfo, TextureType, TextureUsageBit } from '../gfx';
import type { Camera } from '../render-scene/scene/camera';
import { SetIndex } from './define';
import { getCameraViewport } from './pipeline-funcs';
import { PipelineStateManager } from './pipeline-state-manager';
import type { RenderPipeline } from './render-pipeline';
import type { PipelineInputAssemblerData } from './render-types';

/** One reusable, viewport-sized target per scaled camera in the current frame. */
export class CameraScalePass {
    public framebuffer: Framebuffer | null = null;
    public readonly area = new Rect();
    public scale = 1;
    private _pso!: PipelineState;
    private _outputPass!: RenderPass;
    private _outputID = 0;
    private _clearFlag = 0;
    private _screenScale = 1;
    public renderPass!: RenderPass;
    private readonly _destination = new Rect();
    private readonly _material = new Material();

    constructor (private readonly _quad: PipelineInputAssemblerData) {}

    /** Prepare everything that can fail before the camera UBO or a render pass is recorded. */
    public setup (pipeline: RenderPipeline, camera: Camera, area: Rect, destination: Rect, scale: number): boolean {
        // Preserve RenderTexture precision. Fall back to direct drawing if the format cannot be filtered.
        const { framebuffer: outputBuffer, swapchain } = camera.window;
        const format = swapchain ? Format.RGBA8 : outputBuffer.colorTextures[0]!.format;
        const required = FormatFeatureBit.SAMPLED_TEXTURE | FormatFeatureBit.LINEAR_FILTER;
        if (!swapchain && (pipeline.device.getFormatFeatures(format) & required) !== required) return false;
        if (!this._material.passes.length) {
            this._material.initialize({ effectName: 'pipeline/legacy-camera-copy' });
        }
        const pass = this._material.passes[0];
        const shader = pass?.getShaderVariant();
        const sampler = pipeline.globalDSManager.linearSampler;
        if (!shader || !pass.descriptorSet || !sampler || !shader.ensureCompiled()) return false;
        const output = pipeline.getRenderPass(camera.clearFlag, outputBuffer);
        if (!output) return false;
        this._pso = PipelineStateManager.getOrCreatePipelineState(pipeline.device, pass, shader, output, this._quad.quadIA!);
        if (!this._pso) return false;
        this._outputPass = output;
        this._outputID = outputBuffer.objectID;
        this._clearFlag = camera.clearFlag;
        this._screenScale = camera.screenScale;
        this._destination.copy(destination);
        this.area.copy(area);
        this.scale = scale;
        const { width, height } = area;
        const current = this.framebuffer?.colorTextures[0];
        const formatChanged = current?.format !== format;
        if (!formatChanged && current?.width === width && current.height === height) return true;
        this._destroyFramebuffer();
        if (formatChanged) {
            const renderPass = pipeline.createRenderPass(ClearFlagBit.ALL, format, Format.DEPTH_STENCIL);
            if (!renderPass) return false;
            this.renderPass?.destroy();
            this.renderPass = renderPass;
        }
        const device = pipeline.device;
        const color = device.createTexture(new TextureInfo(
            TextureType.TEX2D,
            TextureUsageBit.COLOR_ATTACHMENT | TextureUsageBit.SAMPLED,
            format,
            width,
            height,
        ));
        if (!color) return false;
        let depth: Texture | null = null;
        try {
            depth = device.createTexture(new TextureInfo(
                TextureType.TEX2D,
                TextureUsageBit.DEPTH_STENCIL_ATTACHMENT,
                Format.DEPTH_STENCIL,
                width,
                height,
            ));
            if (!depth) return false;
            const framebuffer = device.createFramebuffer(new FramebufferInfo(this.renderPass, [color], depth));
            if (!framebuffer || framebuffer.isComplete === false) {
                framebuffer?.destroy();
                return false;
            }
            this.framebuffer = framebuffer;
            const set = pass.descriptorSet;
            set.bindTexture(0, color);
            set.bindSampler(0, sampler);
            set.update();
            return true;
        } finally {
            if (!this.framebuffer) {
                color.destroy();
                depth?.destroy();
            }
        }
    }

    /** A camera listener can change the output after the passes for this frame were prepared. */
    public matchesCamera (camera: Camera, viewport: Rect): boolean {
        const dst = this._destination;
        getCameraViewport(camera, viewport);
        return this._outputID === camera.window.framebuffer.objectID && this._clearFlag === camera.clearFlag
            && this._screenScale === camera.screenScale && dst.x === viewport.x && dst.y === viewport.y
            && dst.width === viewport.width && dst.height === viewport.height;
    }

    public present (pipeline: RenderPipeline, camera: Camera, colors: Color[]): RenderPass {
        const cmd = pipeline.commandBuffers[0];
        cmd.endRenderPass();
        const framebuffer = camera.window.framebuffer;
        const renderPass = this._outputPass;
        cmd.beginRenderPass(renderPass, framebuffer, this._destination, colors, camera.clearDepth, camera.clearStencil);
        const pass = this._material.passes[0];
        const ia = this._quad.quadIA!;
        cmd.bindPipelineState(this._pso);
        cmd.bindDescriptorSet(SetIndex.GLOBAL, pipeline.descriptorSet);
        cmd.bindDescriptorSet(SetIndex.MATERIAL, pass.descriptorSet);
        cmd.bindInputAssembler(ia);
        cmd.draw(ia);
        return renderPass;
    }

    private _destroyFramebuffer (): void {
        if (!this.framebuffer) return;
        const color = this.framebuffer.colorTextures[0]!;
        const depth = this.framebuffer.depthStencilTexture!;
        this.framebuffer.destroy();
        this.framebuffer = null;
        color.destroy();
        depth.destroy();
    }

    public destroy (): void {
        this._material.destroy();
        this._destroyFramebuffer();
        this.renderPass?.destroy();
    }
}
