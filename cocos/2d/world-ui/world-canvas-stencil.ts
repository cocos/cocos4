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

import { ComparisonFunc, type DepthStencilState } from '../../gfx';
import type { Material } from '../../asset/assets';
import { Stage, StencilManager, STENCIL_STAGE_SHIFT } from '../renderer/stencil-manager';

const WORLD_DEPTH_HASH = 1 << 30;

/** Direct roots own their stencil stack and cached states. Material depth overrides do not apply here. */
export class WorldCanvasStencil extends StencilManager {
    public override getStencilStage (stage: Stage, _mat?: Material): DepthStencilState {
        const key = (stage << STENCIL_STAGE_SHIFT) | this.getMaskStackSize();
        const cached = this.stencilStateMap.get(key);
        if (cached) return cached;

        // The base manager builds and indexes the mask pattern in this instance's cache.
        const state = super.getStencilStage(stage);
        // Fullscreen stencil clear quads sit at z_ndc = 0 (window depth 0.5 in GL/GLES)
        // and write only stencil bits, so they must bypass scene depth testing.
        state.depthTest = stage !== Stage.CLEAR && stage !== Stage.CLEAR_INVERTED;
        state.depthWrite = false;
        state.depthFunc = ComparisonFunc.LESS_EQUAL;
        return state;
    }

    public override getStencilHash (stage: Stage): number {
        return WORLD_DEPTH_HASH | super.getStencilHash(stage);
    }
}
