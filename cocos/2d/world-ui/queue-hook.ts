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

import { DepthStencilAttachment, Format, FramebufferInfo, RenderPassInfo, TextureInfo, TextureType, TextureUsageBit } from '../../gfx';
import type { Device, Framebuffer, RenderPass, Texture } from '../../gfx';
import type { Camera } from '../../render-scene/scene';
import { hasWorldCanvasInView } from './surface';

// Direct is the default world-space renderer.
export const clipWorldCanvas = true;
export { recordCanvas } from './record-canvas';
export { WorldCanvasStencil } from './world-canvas-stencil';

const failedFramebuffers = new WeakMap<Framebuffer, string>();

/** Keep the camera's color target and give root clipping and nested masks real stencil storage. */
export function prepareCanvasFramebuffer (device: Device, framebuffer: Framebuffer, camera: Camera): Framebuffer | null {
    const sizeKey = `${framebuffer.width}x${framebuffer.height}`;
    if (failedFramebuffers.get(framebuffer) === sizeKey) return null;
    if (!hasWorldCanvasInView(camera.scene, camera.visibility)) return null;
    const pass = framebuffer.renderPass;
    const attachment = new DepthStencilAttachment();
    if (pass.depthStencilAttachment) attachment.copy(pass.depthStencilAttachment);
    attachment.format = Format.DEPTH_STENCIL;
    const info = framebuffer.depthStencilTexture
        ? new TextureInfo().copy(framebuffer.depthStencilTexture.info)
        : new TextureInfo(
            TextureType.TEX2D,
            TextureUsageBit.DEPTH_STENCIL_ATTACHMENT,
            Format.DEPTH_STENCIL,
            framebuffer.width,
            framebuffer.height,
        );
    info.format = Format.DEPTH_STENCIL;
    let depth: Texture | null = null;
    let renderPass: RenderPass | null = null;
    let replacement: Framebuffer | null = null;
    let valid = false;
    try {
        depth = device.createTexture(info);
        if (!depth) return null;
        renderPass = device.createRenderPass(new RenderPassInfo(pass.colorAttachments.slice(), attachment, undefined, pass.subPasses.slice()));
        if (!renderPass) return null;
        replacement = device.createFramebuffer(new FramebufferInfo(renderPass, framebuffer.colorTextures as Texture[], depth));
        if (!replacement || replacement.isComplete === false) return null;
        valid = true;
        return replacement;
    } catch {
        return null;
    } finally {
        if (!valid) {
            failedFramebuffers.set(framebuffer, sizeKey);
            replacement?.destroy();
            renderPass?.destroy();
            depth?.destroy();
        }
    }
}
