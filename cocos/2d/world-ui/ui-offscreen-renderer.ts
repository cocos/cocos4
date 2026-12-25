/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 http://www.cocos.com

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

import { JSB } from 'internal:constants';
import { cclegacy, Mat4, Rect as ViewRect, Vec3 } from '../../core';
import {
    AccessFlagBit, BufferInfo, BufferUsageBit, BufferViewInfo, Color, ColorAttachment, CommandBufferInfo, DepthStencilAttachment,
    DescriptorSetInfo, Format, FramebufferInfo, GeneralBarrierInfo, MemoryUsageBit, Rect, RenderPassInfo,
    StoreOp, SurfaceTransform, TextureInfo, TextureType, TextureUsageBit,
} from '../../gfx';
import type { Buffer, CommandBuffer, DescriptorSet, DescriptorSetLayout, Device, Framebuffer, RenderPass, Texture } from '../../gfx';
import { Camera, CameraUsage } from '../../render-scene/scene/camera';
import { PipelineUBO } from '../../rendering/pipeline-ubo';
import type { Root } from '../../root';
import type { Pass } from '../../render-scene/core/pass';
import type { RenderScene } from '../../render-scene/core/render-scene';
import { SetIndex, UBOCamera, UBOGlobal } from '../../rendering/define';
import { PipelineStateManager } from '../../rendering/pipeline-state-manager';
import { isWorldSurfaceVisible, type WorldSurface } from './surface';

declare module '../renderer/native-2d' {
    interface NativeBatcher2d {
        getWorldUISetLayout(reference: Pass): DescriptorSetLayout;
        bindWorldUIBuffers(reference: Pass, descriptors: DescriptorSet, globals: Buffer, view: Buffer): void;
        drawWorldUIBatches(scene: RenderScene, reference: Pass, pass: RenderPass, commands: CommandBuffer): void;
    }
}

const sizeOffsets = [UBOGlobal.SCREEN_SIZE_OFFSET, UBOGlobal.NATIVE_SIZE_OFFSET];
const cameraOffsets = [0];
const unitExtent = { width: 1, height: 1 };
const clear = [new Color(0, 0, 0, 0)];
const uniformUsage = BufferUsageBit.UNIFORM | BufferUsageBit.TRANSFER_DST;
const uniformMemory = MemoryUsageBit.HOST | MemoryUsageBit.DEVICE;

/** Shader input for the panel's orthographic projection. Never registered with a scene or window. */
class PanelView {
    readonly position = new Vec3();
    aspect = 1;
    private readonly _axisLengths = new Vec3();
    readonly node = { worldMatrix: new Mat4() };
    readonly matView = new Mat4();
    readonly matProj = new Mat4();
    readonly matProjInv = new Mat4();
    readonly matViewProj = new Mat4();
    readonly matViewProjInv = new Mat4();
    readonly nearClip = 0.01;
    readonly farClip = 2000;
    readonly exposure = Camera.standardExposureValue;
    readonly viewport = new ViewRect(0, 0, 1, 1);
    readonly surfaceTransform = SurfaceTransform.IDENTITY;
    readonly cameraUsage = CameraUsage.GAME;

    constructor (readonly scene: RenderScene, readonly window: Rect, private readonly _device: Device) {}

    getClipSpaceMinz (): number { return this._device.capabilities.clipSpaceMinZ; }

    update (surface: WorldSurface): boolean {
        const node = surface.root.node;
        const rect = node._getUITransformComp()!;
        const world = node.worldMatrix;
        const axes = this._axisLengths;
        axes.set(
            Math.hypot(world.m00, world.m01, world.m02),
            Math.hypot(world.m04, world.m05, world.m06),
            Math.hypot(world.m08, world.m09, world.m10),
        );
        const width = rect.width * axes.x;
        const height = rect.height * axes.y;
        if (!width || !height || Math.abs(Mat4.determinant(world)) <= Number.EPSILON * axes.x * axes.y * axes.z) return false;

        // World vertices must land at their original Canvas coordinates, including under reflection or shear.
        // Map world -> local -> view. Keep local Z unscaled with a wide 2D-like range for tilted children.
        const viewFromLocal = this.node.worldMatrix;
        Mat4.identity(viewFromLocal);
        viewFromLocal.m00 = axes.x;
        viewFromLocal.m05 = axes.y;
        viewFromLocal.m12 = (rect.anchorX - 0.5) * width;
        viewFromLocal.m13 = (rect.anchorY - 0.5) * height;
        viewFromLocal.m14 = -1000;
        Mat4.invert(this.matView, world);
        Mat4.multiply(this.matView, viewFromLocal, this.matView);
        Mat4.invert(this.node.worldMatrix, this.matView);
        Mat4.getTranslation(this.position, this.node.worldMatrix);
        const x = width * 0.5;
        const y = height * 0.5;
        this.aspect = Math.abs(width / height);
        const caps = this._device.capabilities;
        Mat4.ortho(this.matProj, -x, x, -y, y, this.nearClip, this.farClip, caps.clipSpaceMinZ, caps.clipSpaceSignY);
        Mat4.invert(this.matProjInv, this.matProj);
        Mat4.multiply(this.matViewProj, this.matProj, this.matView);
        Mat4.invert(this.matViewProjInv, this.matViewProj);
        return true;
    }
}

export interface OffscreenDepthPool {
    acquireDepth(width: number, height: number): Texture;
    releaseDepth(width: number, height: number): void;
}

export class OffscreenTarget {
    readonly area = new Rect(0, 0, 1, 1);
    readonly color: Texture;
    readonly framebuffer: Framebuffer;
    readonly descriptors: DescriptorSet;
    readonly view: Buffer;
    readonly globals: Buffer;
    declare private readonly _cameraBindingView?: Buffer;
    private _depth: Texture;
    private _destroyed = false;
    readonly projection: PanelView;
    enabled = false;
    private _contentVersion = 1;
    private _collectedVersion = 0;
    private _renderedVersion = 0;

    constructor (
        device: Device,
        pass: RenderPass,
        readonly surface: WorldSurface,
        readonly reference: Pass,
        readonly syncGeometry: () => void,
        private readonly _depthPool?: OffscreenDepthPool,
    ) {
        this.projection = new PanelView(surface.content, this.area, device);
        this.color = device.createTexture(new TextureInfo(
            TextureType.TEX2D,
            TextureUsageBit.COLOR_ATTACHMENT | TextureUsageBit.SAMPLED,
            Format.RGBA8,
            1,
            1,
        ));
        this._depth = _depthPool
            ? _depthPool.acquireDepth(1, 1)
            : device.createTexture(new TextureInfo(
                TextureType.TEX2D,
                TextureUsageBit.DEPTH_STENCIL_ATTACHMENT,
                Format.DEPTH_STENCIL,
                1,
                1,
            ));
        this.framebuffer = device.createFramebuffer(new FramebufferInfo(pass, [this.color], this._depth));
        this.view = device.createBuffer(new BufferInfo(uniformUsage, uniformMemory, UBOCamera.SIZE, UBOCamera.SIZE));
        this.globals = device.createBuffer(new BufferInfo(uniformUsage, uniformMemory, UBOGlobal.SIZE, UBOGlobal.SIZE));
        if (JSB) {
            const batcher = (cclegacy.director.root as Root).batcher2D.nativeObj;
            this.descriptors = device.createDescriptorSet(new DescriptorSetInfo(batcher.getWorldUISetLayout(reference)));
            // CCCamera is a dynamic UBO: update the backing buffer, bind its view.
            this._cameraBindingView = device.createBuffer(new BufferViewInfo(this.view, 0, UBOCamera.SIZE));
            batcher.bindWorldUIBuffers(reference, this.descriptors, this.globals, this._cameraBindingView);
        } else {
            this.descriptors = device.createDescriptorSet(new DescriptorSetInfo(reference.pipelineLayout.setLayouts[SetIndex.GLOBAL]));
            for (const block of reference.getShaderVariant()!.blocks) {
                if (block.set !== SetIndex.GLOBAL) continue;
                if (block.name === UBOCamera.NAME) this.descriptors.bindBuffer(block.binding, this.view);
                if (block.name === UBOGlobal.NAME) this.descriptors.bindBuffer(block.binding, this.globals);
            }
            this.descriptors.update();
        }
    }

    resize (width: number, height: number): void {
        if (width === this.area.width && height === this.area.height) return;
        const prevWidth = this.area.width;
        const prevHeight = this.area.height;
        this.area.width = width;
        this.area.height = height;
        const pass = this.framebuffer.renderPass;
        this.framebuffer.destroy();
        this.color.resize(width, height);
        if (this._depthPool) {
            this._depth = this._depthPool.acquireDepth(width, height);
            this._depthPool.releaseDepth(prevWidth, prevHeight);
        } else {
            this._depth.resize(width, height);
        }
        this.framebuffer.initialize(new FramebufferInfo(pass, [this.color], this._depth));
        this.markDirty();
    }

    markDirty (): void {
        // Coalesce changes until collection. Later changes belong to the next draw.
        if (this._contentVersion === this._collectedVersion) ++this._contentVersion;
    }

    beginCollect (): void {
        this._collectedVersion = this._contentVersion;
    }

    finishRedraw (): void {
        this._renderedVersion = this._collectedVersion;
    }

    needsRedraw (): boolean {
        // A native batch may already be stale when a BeforeCommit listener edits this panel.
        const version = JSB ? this._collectedVersion : this._contentVersion;
        return version !== this._renderedVersion;
    }

    destroy (): void {
        if (this._destroyed) return;
        this._destroyed = true;
        this.framebuffer.destroy();
        this.color.destroy();
        if (this._depthPool) {
            this._depthPool.releaseDepth(this.area.width, this.area.height);
        } else {
            this._depth.destroy();
        }
        this.descriptors.destroy();
        if (JSB) this._cameraBindingView!.destroy();
        this.globals.destroy();
        this.view.destroy();
    }
}

/** Record all producer passes after the UI meshes are uploaded, before any scene consumer. */
export class UIOffscreenRenderer implements OffscreenDepthPool {
    readonly pass: RenderPass;
    private readonly _commands: CommandBuffer;
    readonly targets = new Set<OffscreenTarget>();
    private readonly _recorded: OffscreenTarget[] = [];
    private readonly _depths = new Map<string, { texture: Texture; refs: number }>();
    private readonly _cameraData = new Float32Array(UBOCamera.COUNT);
    private readonly _globalData = new Float32Array(UBOGlobal.COUNT);
    private readonly _onContextRestored = (): void => { this.markAllDirty(); };
    private _contextCanvas: HTMLCanvasElement | null = null;

    constructor (readonly device: Device) {
        const color = new ColorAttachment();
        color.format = Format.RGBA8;
        color.barrier = device.getGeneralBarrier(new GeneralBarrierInfo(
            AccessFlagBit.FRAGMENT_SHADER_READ_TEXTURE,
            AccessFlagBit.FRAGMENT_SHADER_READ_TEXTURE,
        ));
        const depth = new DepthStencilAttachment();
        depth.format = Format.DEPTH_STENCIL;
        depth.depthStoreOp = depth.stencilStoreOp = StoreOp.DISCARD;
        this.pass = device.createRenderPass(new RenderPassInfo([color], depth));
        this._commands = device.createCommandBuffer(new CommandBufferInfo(device.queue));
        cclegacy.director.on(cclegacy.Director.EVENT_BEFORE_RENDER, this.render, this);
        cclegacy.game?.on?.(cclegacy.Game?.EVENT_SHOW ?? 'game_on_show', this.markAllDirty, this);
        const canvas = cclegacy.game?.canvas as HTMLCanvasElement | null | undefined;
        if (canvas && typeof canvas.addEventListener === 'function') {
            this._contextCanvas = canvas;
            canvas.addEventListener('webglcontextrestored', this._onContextRestored);
        }
    }

    markAllDirty (): void {
        for (const target of this.targets) {
            target.markDirty();
        }
    }

    acquireDepth (width: number, height: number): Texture {
        const key = `${width}x${height}`;
        let entry = this._depths.get(key);
        if (!entry) {
            const texture = this.device.createTexture(new TextureInfo(
                TextureType.TEX2D,
                TextureUsageBit.DEPTH_STENCIL_ATTACHMENT,
                Format.DEPTH_STENCIL,
                width,
                height,
            ));
            entry = { texture, refs: 0 };
            this._depths.set(key, entry);
        }
        entry.refs++;
        return entry.texture;
    }

    releaseDepth (width: number, height: number): void {
        const key = `${width}x${height}`;
        const entry = this._depths.get(key);
        if (!entry) return;
        entry.refs--;
        if (entry.refs <= 0) {
            entry.texture.destroy();
            this._depths.delete(key);
        }
    }

    private updateUniforms (target: OffscreenTarget): void {
        const data = this._cameraData;
        PipelineUBO.updateCameraUBOView((cclegacy.director.root as Root).pipeline, data, target.projection);
        // The scene pipeline may live in C++ or in a render graph. Use this device's convention.
        const caps = this.device.capabilities;
        data[UBOCamera.CAMERA_POS_OFFSET + 3] = (caps.screenSpaceSignY > 0 ? 2 : 0) + (caps.clipSpaceSignY > 0 ? 1 : 0);
        const { width, height } = target.area;
        data[UBOCamera.VIEW_PORT_OFFSET + 2] = width;
        data[UBOCamera.VIEW_PORT_OFFSET + 3] = height;
        target.view.update(data);
        const globals = this._globalData;
        for (const offset of sizeOffsets) {
            globals[offset] = width;
            globals[offset + 1] = height;
            globals[offset + 2] = 1 / width;
            globals[offset + 3] = 1 / height;
        }
        target.globals.update(globals);
    }

    private render (): void {
        const { director } = cclegacy;
        const cmd = this._commands;
        const recorded = this._recorded;
        recorded.length = 0;
        for (const target of this.targets) {
            // Native freezes the geometry before collection. Web also sees late ancestor changes.
            if (!JSB && target.surface.root.node.hasChangedFlags) target.syncGeometry();
            if (!target.enabled || target.surface.skippedCollect || !target.needsRedraw() || !isWorldSurfaceVisible(target.surface)) continue;
            if (!recorded.length) {
                PipelineUBO.updateGlobalUBOView(unitExtent, this._globalData);
                cmd.begin();
            }
            this.updateUniforms(target);
            cmd.beginRenderPass(this.pass, target.framebuffer, target.area, clear, 1, 0);
            if (JSB) cmd.bindDescriptorSet(SetIndex.GLOBAL, target.descriptors, cameraOffsets);
            else cmd.bindDescriptorSet(SetIndex.GLOBAL, target.descriptors);
            if (JSB) {
                director.root.batcher2D.nativeObj.drawWorldUIBatches(target.surface.content, target.reference, this.pass, cmd);
            } else {
                for (const batch of target.surface.content.batches) {
                    if (!batch.visFlags) continue;
                    for (let i = 0; i < batch.shaders.length; ++i) {
                        const materialPass = batch.passes[i];
                        if (materialPass.phaseID !== target.reference.phaseID || materialPass.phase !== target.reference.phase) continue;
                        const ia = batch.inputAssembler!;
                        cmd.bindPipelineState(PipelineStateManager.getOrCreatePipelineState(
                            this.device,
                            materialPass,
                            batch.shaders[i],
                            this.pass,
                            ia,
                        ));
                        cmd.bindDescriptorSet(SetIndex.MATERIAL, materialPass.descriptorSet);
                        cmd.bindDescriptorSet(SetIndex.LOCAL, batch.descriptorSet!);
                        cmd.bindInputAssembler(ia);
                        cmd.draw(ia);
                    }
                }
            }
            cmd.endRenderPass();
            recorded.push(target);
        }
        if (!recorded.length) return;
        cmd.end();
        if (JSB) this.device.flushCommands([cmd]);
        this.device.queue.submit([cmd]);
        for (let i = 0; i < recorded.length; ++i) recorded[i].finishRedraw();
        recorded.length = 0;
    }

    destroy (): void {
        cclegacy.director.off(cclegacy.Director.EVENT_BEFORE_RENDER, this.render, this);
        cclegacy.game?.off?.(cclegacy.Game?.EVENT_SHOW ?? 'game_on_show', this.markAllDirty, this);
        if (this._contextCanvas) {
            this._contextCanvas.removeEventListener('webglcontextrestored', this._onContextRestored);
            this._contextCanvas = null;
        }
        for (const entry of this._depths.values()) {
            entry.texture.destroy();
        }
        this._depths.clear();
        this._commands.destroy();
        this.pass.destroy();
    }
}
