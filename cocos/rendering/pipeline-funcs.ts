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

import { EDITOR, EDITOR_NOT_IN_PREVIEW } from 'internal:constants';
import { ClearFlagBit, CommandBuffer, Device, Rect, RenderPass, Viewport } from '../gfx';
import { IVec4Like } from '../core';
import { PipelineStateManager } from './pipeline-state-manager';
import { isEnableEffect, SetIndex } from './define';
import { SkyBoxFlagValue } from '../render-scene/scene/camera';
import { Camera, Model } from '../render-scene/scene';
import { Layers } from '../scene-graph/layers';

const profilerViewport = new Viewport();
const profilerScissor = new Rect();

// Match the float viewport and product used by Native, including at half-pixel boundaries.
function pixelEdge (origin: number, extent: number, size: number): number {
    const edge = Math.fround(Math.fround(origin) + Math.fround(extent));
    return Math.round(Math.fround(edge * size));
}

/** Round shared edges once, including direct draws next to a scaled viewport. */
export function getCameraViewport (camera: Camera, out: Rect): void {
    const { viewport, window } = camera;
    out.x = pixelEdge(viewport.x, 0, window.width);
    out.y = pixelEdge(viewport.y, 0, window.height);
    out.width = pixelEdge(viewport.x, viewport.width, window.width) - out.x;
    out.height = pixelEdge(viewport.y, viewport.height, window.height) - out.y;
}

/** Returns the effective scale, or zero when the camera must draw directly. */
export function getScaledCameraArea (camera: Camera, area: Rect, destination?: Rect, requestedScale = camera.screenScale): number {
    const scale = Math.fround(requestedScale);
    if (!(scale > 0 && scale < 1)) return 0;
    const flags = camera.clearFlag;
    if (!(flags & (ClearFlagBit.COLOR | SkyBoxFlagValue.VALUE))
        || (flags & ClearFlagBit.DEPTH_STENCIL) !== ClearFlagBit.DEPTH_STENCIL) return 0;

    const dst = destination ?? area;
    getCameraViewport(camera, dst);
    const { width, height } = dst;
    if (width <= 0 || height <= 0) return 0;
    area.x = area.y = 0;
    area.width = Math.max(1, Math.floor(Math.fround(width * scale)));
    area.height = Math.max(1, Math.floor(Math.fround(height * scale)));
    return scale;
}

/**
 * @en Convert color in SRGB space to linear space
 * @zh SRGB 颜色空间转换为线性空间。
 * @param out Output color object
 * @param gamma Gamma value in SRGB space
 */
export function SRGBToLinear (out: IVec4Like, gamma: IVec4Like): void {
    // out.x = Math.pow(gamma.x, 2.2);
    // out.y = Math.pow(gamma.y, 2.2);
    // out.z = Math.pow(gamma.z, 2.2);
    out.x = gamma.x * gamma.x;
    out.y = gamma.y * gamma.y;
    out.z = gamma.z * gamma.z;
}

/**
 * @en Convert color in linear space to SRGB space
 * @zh 线性空间转换为 SRGB 颜色空间。
 * @param out Output color object
 * @param linear Color value in linear space
 */
export function LinearToSRGB (out: IVec4Like, linear: IVec4Like): void {
    // out.x = Math.pow(linear.x, 0.454545);
    // out.y = Math.pow(linear.y, 0.454545);
    // out.z = Math.pow(linear.z, 0.454545);
    out.x = Math.sqrt(linear.x);
    out.y = Math.sqrt(linear.y);
    out.z = Math.sqrt(linear.z);
}

let profilerCamera: Camera | null = null;

export function getProfilerCamera (): Camera | null {
    return profilerCamera;
}

export function decideProfilerCamera (cameras: Camera[]): void {
    for (let i = cameras.length - 1; i >= 0; --i) {
        const camera = cameras[i];
        if (camera.window.swapchain) {
            profilerCamera = camera;
            return;
        }
    }
    profilerCamera = null;
}

export function renderProfiler (device: Device, renderPass: RenderPass, cmdBuff: CommandBuffer, profiler: Model | null, camera: Camera): void {
    if (isEnableEffect()) {
        return;
    }
    if (!profiler || !profiler.enabled) {
        return;
    }

    if (EDITOR && EDITOR_NOT_IN_PREVIEW) {
        if (!(camera.visibility & Layers.Enum.PROFILER)) {
            return;
        }
    } else if (camera !== profilerCamera) {
        return;
    }

    const { inputAssembler, passes, shaders, descriptorSet } = profiler.subModels[0];
    profilerViewport.width = profilerScissor.width = camera.window.width;
    profilerViewport.height = profilerScissor.height = camera.window.height;
    const pso = PipelineStateManager.getOrCreatePipelineState(device, passes[0], shaders[0], renderPass, inputAssembler);

    cmdBuff.setViewport(profilerViewport);
    cmdBuff.setScissor(profilerScissor);
    cmdBuff.bindPipelineState(pso);
    cmdBuff.bindDescriptorSet(SetIndex.MATERIAL, passes[0].descriptorSet);
    cmdBuff.bindDescriptorSet(SetIndex.LOCAL, descriptorSet);
    cmdBuff.bindInputAssembler(inputAssembler);
    cmdBuff.draw(inputAssembler);
}
