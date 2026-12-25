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

import type { CommandBuffer, Device, Framebuffer, RenderPass } from '../../gfx';
import type { Camera } from '../../render-scene/scene';
import type { SubModel } from '../../render-scene/scene/submodel';
import type { StencilManager } from '../renderer/stencil-manager';

// Screen-only and RT builds have no transparent-queue interception.
export const clipWorldCanvas = false;
export const prepareCanvasFramebuffer: ((device: Device, framebuffer: Framebuffer, camera: Camera) => Framebuffer | null) | null = null;
export const recordCanvas: ((
    model: SubModel, device: Device, renderPass: RenderPass, commands: CommandBuffer, subpass?: number,
) => boolean) | null = null;
export const WorldCanvasStencil: new () => StencilManager = null as unknown as (new () => StencilManager);
