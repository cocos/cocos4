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

import { cclegacy } from '../../core';
import type { Root } from '../../root';
import { NodeEventType } from '../../scene-graph/node-event';
import { Material } from '../../asset/assets/material';
import { Address, Filter, SamplerInfo } from '../../gfx';
import { installSurfaceRenderer, type WorldSurface } from './surface';
import { RTContentObserver } from './rt-dirty';
import { SurfaceMesh } from './surface-mesh';
import { OffscreenTarget, UIOffscreenRenderer } from './ui-offscreen-renderer';

class TextureSurface {
    private readonly _material = new Material();
    private readonly _mesh!: SurfaceMesh;
    private readonly _target!: OffscreenTarget;
    private readonly _observer!: RTContentObserver;

    constructor (private readonly _surface: WorldSurface, private readonly _renderer: UIOffscreenRenderer) {
        try {
            this._material.initialize({ effectName: 'for2d/builtin-world-ui-surface' });
            const pass = this._material.passes[0];
            const binding = pass.getBinding('mainTexture');
            const target = this._target = new OffscreenTarget(
                _renderer.device,
                _renderer.pass,
                _surface,
                pass,
                () => this.syncProjection(),
                _renderer,
                (color) => {
                    pass.bindTexture(binding, color);
                    pass.update();
                },
            );
            pass.bindTexture(binding, target.color);
            pass.bindSampler(binding, _renderer.device.getSampler(new SamplerInfo(
                Filter.LINEAR,
                Filter.LINEAR,
                Filter.NONE,
                Address.CLAMP,
                Address.CLAMP,
            )));
            this._mesh = new SurfaceMesh(_surface.root, this._material);
            _surface.mesh = this._mesh;
            const node = _surface.root.node;
            _surface.prepareCollect = (): void => {
                // Freeze the offscreen projection right before Batcher2D bakes world vertices,
                // so late EVENT_BEFORE_COMMIT transforms never misalign the cached frame.
                this.syncProjection();
                target.beginCollect();
            };
            _surface.shouldRedraw = (): boolean => this._target.needsRedraw();
            _surface.markDirty = (): void => target.markDirty();
            node.on(NodeEventType.SIZE_CHANGED, this.onLayoutChanged, this);
            node.on(NodeEventType.ANCHOR_CHANGED, this.onLayoutChanged, this);
            node.on(NodeEventType.TRANSFORM_CHANGED, this.syncLayout, this);
            this.syncProjection();
            this._observer = new RTContentObserver(target);
            _renderer.targets.add(target);
        } catch (err) {
            this.destroy();
            throw err;
        }
    }

    private onLayoutChanged (): void {
        this._target.markDirty();
        this.syncLayout();
    }

    private syncLayout (): boolean {
        const node = this._surface.root.node;
        const t = node._getUITransformComp()!;
        const wasEnabled = this._target.enabled;
        const ratio = this._target.projection.measure(this._surface);
        const enabled = ratio > 0;
        this._target.enabled = enabled;
        this._mesh.setEnabled(enabled);
        if (!enabled) return false;
        if (!wasEnabled) this._target.markDirty();
        const cap = this._renderer.device.capabilities.maxTextureSize;
        const maxW = Math.min(cap, Math.max(1, t.width));
        const maxH = Math.min(cap, Math.max(1, t.height));
        const pixels = Math.min(maxH, maxW / ratio);
        this._target.requestResize(Math.max(1, Math.round(pixels * ratio)), Math.max(1, Math.round(pixels)));
        return true;
    }

    private syncProjection (): void {
        if (this.syncLayout()) {
            this._target.projection.update(this._surface);
        }
    }

    destroy (): void {
        this._observer?.destroy();
        this._surface.root.node.targetOff(this);
        this._surface.prepareCollect = undefined;
        this._surface.shouldRedraw = undefined;
        this._surface.markDirty = undefined;
        this._surface.mesh = undefined;
        if (this._target) this._renderer.targets.delete(this._target);
        this._mesh?.destroy();
        this._material.destroy();
        this._target?.destroy();
    }
}

const displays = new Map<WorldSurface, TextureSurface>();
let renderer: UIOffscreenRenderer | undefined;
installSurfaceRenderer({
    hasNativeBinding (nativeObj): boolean {
        return typeof nativeObj.getWorldUISetLayout === 'function'
            && typeof nativeObj.bindWorldUIBuffers === 'function'
            && typeof nativeObj.drawWorldUIBatches === 'function';
    },
    attach (surface) {
        const created = !renderer;
        renderer ??= new UIOffscreenRenderer((cclegacy.director.root as Root).device);
        try {
            displays.set(surface, new TextureSurface(surface, renderer));
        } catch (err) {
            if (created && !displays.size) {
                renderer.destroy();
                renderer = undefined;
            }
            throw err;
        }
    },
    detach (surface) {
        displays.get(surface)?.destroy();
        displays.delete(surface);
        if (!displays.size) {
            renderer?.destroy();
            renderer = undefined;
        }
    },
});
