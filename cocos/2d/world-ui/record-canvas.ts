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

import { CommandBuffer, Device, Format, FormatInfos, RenderPass } from '../../gfx';
import { SubModel } from '../../render-scene/scene/submodel';
import { PipelineStateManager } from '../../rendering/pipeline-state-manager';
import { SetIndex } from '../../rendering/define';
import type { WorldSurface } from './surface';

export const bySubModel = new WeakMap<SubModel, WorldSurface>();

/** Replay the entire UI group at the position of its ordinary transparent model. */
export function recordCanvas (subModel: SubModel, device: Device, renderPass: RenderPass, commands: CommandBuffer, subpass = 0): boolean {
    const surface = bySubModel.get(subModel);
    if (!surface) return false;
    const batches = surface.content.batches;
    // A color-only pass cannot enforce the Canvas bounds. Consume the marker without drawing it.
    const dsFormat = renderPass.depthStencilAttachment?.format ?? Format.UNKNOWN;
    if (batches.length <= 1 || !FormatInfos[dsFormat]?.hasStencil) return true;
    const subPass = renderPass.subPasses?.[subpass];
    if (subPass && (subPass.depthStencil < 0 || subPass.depthStencil === 0xFFFFFFFF)) {
        return true;
    }
    const markerPass = subModel.passes[0];
    for (let b = 0; b < batches.length; ++b) {
        if (b === 1) {
            // Batcher2D emits the root clear first. Fill the actual projected quad before
            // any content, using this viewer's bound globals and the proxy's local transform.
            const ia = subModel.inputAssembler;
            commands.bindPipelineState(PipelineStateManager.getOrCreatePipelineState(device, markerPass, subModel.shaders[0], renderPass, ia));
            commands.bindDescriptorSet(SetIndex.MATERIAL, markerPass.descriptorSet);
            commands.bindDescriptorSet(SetIndex.LOCAL, subModel.descriptorSet);
            commands.bindInputAssembler(ia);
            commands.draw(ia);
        }
        const batch = batches[b];
        if (b > 0 && batch.visFlags === 0) continue;
        const ia = batch.inputAssembler!;
        for (let i = 0; i < batch.shaders.length; ++i) {
            const pass = batch.passes[i];
            if (b > 0 && (pass.phaseID !== markerPass.phaseID || pass.phase !== markerPass.phase || pass.passID !== markerPass.passID)) {
                continue;
            }
            const pso = PipelineStateManager.getOrCreatePipelineState(device, pass, batch.shaders[i], renderPass, ia);
            commands.bindPipelineState(pso);
            commands.bindDescriptorSet(SetIndex.MATERIAL, pass.descriptorSet);
            commands.bindDescriptorSet(SetIndex.LOCAL, batch.descriptorSet!);
            commands.bindInputAssembler(ia);
            commands.draw(ia);
        }
    }
    return true;
}
