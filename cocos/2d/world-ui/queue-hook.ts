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
import type { Device, Framebuffer, Texture } from '../../gfx';
import type { Camera } from '../../render-scene/scene';
import { hasWorldCanvasInView } from './surface';

// Direct is the default world-space renderer.
export const clipWorldCanvas = true;
export { recordCanvas } from './record-canvas';
export { WorldCanvasStencil } from './world-canvas-stencil';

/** Keep the camera's color target and give root clipping and nested masks real stencil storage. */
export function prepareCanvasFramebuffer (device: Device, framebuffer: Framebuffer, camera: Camera): Framebuffer | null {
    if (!hasWorldCanvasInView(camera.scene, camera.visibility)) return null;
    const pass = framebuffer.renderPass;
    const attachment = new DepthStencilAttachment();
    if (pass.depthStencilAttachment) attachment.copy(pass.depthStencilAttachment);
    attachment.format = Format.DEPTH_STENCIL;
    const info = framebuffer.depthStencilTexture
        ? new TextureInfo().copy(framebuffer.depthStencilTexture.info)
        : new TextureInfo(
            TextureType.TEX2D,
            TextureUsageBit.DEPTH_STENCIL_ATTACHMENT | TextureUsageBit.SAMPLED,
            Format.DEPTH_STENCIL,
            framebuffer.width,
            framebuffer.height,
        );
    info.format = Format.DEPTH_STENCIL;
    const depth = device.createTexture(info);
    const renderPass = device.createRenderPass(new RenderPassInfo(pass.colorAttachments.slice(), attachment, undefined, pass.subPasses.slice()));
    return device.createFramebuffer(new FramebufferInfo(renderPass, framebuffer.colorTextures as Texture[], depth));
}
