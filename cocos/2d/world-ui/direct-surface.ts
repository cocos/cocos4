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
import { cclegacy } from '../../core';
import { ColorMask, ComparisonFunc, CullMode, StencilOp } from '../../gfx';
import { Material } from '../../asset/assets/material';
import type { SubModel } from '../../render-scene/scene/submodel';
import { installSurfaceRenderer, type WorldSurface } from './surface';
import { SurfaceMesh } from './surface-mesh';
import { bySubModel } from './record-canvas';

// Only native builds with the Direct backend expose this JSB method.
declare module '../renderer/native-2d' {
    interface NativeBatcher2d {
        setCanvasProxy(model: SubModel, content: WorldSurface['content'] | null): void;
    }
}

const displays = new Map<WorldSurface, { mesh: SurfaceMesh; material: Material }>();

installSurfaceRenderer({
    hasNativeBinding (nativeObj): boolean {
        return typeof nativeObj.setCanvasProxy === 'function';
    },
    attach (surface) {
        const material = new Material();
        try {
            // This transparent submodel supplies visibility, bounds and the queue sort key.
            // Stamp only bit zero. A failing stencil test writes the bit on both faces without
            // touching color or scene depth. Descendant UI masks use the higher levels.
            material.initialize({
                effectName: 'builtin-unlit',
                technique: 1,
                states: {
                    rasterizerState: { cullMode: CullMode.NONE },
                    blendState: { targets: [{ blend: true, blendColorMask: ColorMask.NONE }] },
                    depthStencilState: {
                        depthTest: false,
                        depthWrite: false,
                        stencilTestFront: true,
                        stencilFuncFront: ComparisonFunc.NEVER,
                        stencilFailOpFront: StencilOp.REPLACE,
                        stencilRefFront: 1,
                        stencilWriteMaskFront: 1,
                        stencilTestBack: true,
                        stencilFuncBack: ComparisonFunc.NEVER,
                        stencilFailOpBack: StencilOp.REPLACE,
                        stencilRefBack: 1,
                        stencilWriteMaskBack: 1,
                    },
                },
            });
            const mesh = new SurfaceMesh(surface.root, material, {
                onAttached (marker): void {
                    if (JSB) cclegacy.director.root.batcher2D.nativeObj.setCanvasProxy(marker, surface.content);
                    bySubModel.set(marker, surface);
                },
                onDetached (marker): void {
                    bySubModel.delete(marker);
                    if (JSB) cclegacy.director.root.batcher2D.nativeObj.setCanvasProxy(marker, null);
                },
            });
            surface.mesh = mesh;
            displays.set(surface, { mesh, material });
        } catch (err) {
            material.destroy();
            throw err;
        }
    },
    detach (surface) {
        const display = displays.get(surface);
        if (!display) return;
        displays.delete(surface);
        surface.mesh = undefined;
        display.mesh.destroy();
        display.material.destroy();
    },
});
