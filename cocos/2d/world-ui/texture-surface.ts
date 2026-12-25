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
    private readonly _mesh: SurfaceMesh;
    private readonly _target: OffscreenTarget;
    private readonly _observer: RTContentObserver;

    constructor (private readonly _surface: WorldSurface, private readonly _renderer: UIOffscreenRenderer) {
        this._material.initialize({ effectName: 'for2d/builtin-world-ui-surface' });
        const pass = this._material.passes[0];
        const target = this._target = new OffscreenTarget(_renderer.device, _renderer.pass, _surface, pass, () => this.sync(), _renderer);
        const binding = pass.getBinding('mainTexture');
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
        _surface.prepareCollect = (restored): void => {
            // An ancestor may have moved while collection was suspended.
            if (restored || node.hasChangedFlags) this.sync();
            target.beginCollect();
        };
        _surface.shouldRedraw = (): boolean => this._target.needsRedraw();
        _surface.markDirty = (): void => target.markDirty();
        node.on(NodeEventType.SIZE_CHANGED, this.onLayoutChanged, this);
        node.on(NodeEventType.ANCHOR_CHANGED, this.onLayoutChanged, this);
        node.on(NodeEventType.TRANSFORM_CHANGED, this.sync, this);
        this.sync();
        this._observer = new RTContentObserver(target);
        _renderer.targets.add(target);
    }

    private onLayoutChanged (): void {
        this._target.markDirty();
        this.sync();
    }

    private sync (): void {
        const node = this._surface.root.node;
        const t = node._getUITransformComp()!;
        const wasEnabled = this._target.enabled;
        const enabled = this._target.projection.update(this._surface);
        this._target.enabled = enabled;
        this._mesh.setEnabled(enabled);
        if (!enabled) return;
        if (!wasEnabled) this._target.markDirty();
        const ratio = this._target.projection.aspect;
        const cap = this._renderer.device.capabilities.maxTextureSize;
        const maxW = Math.min(cap, Math.max(1, t.width));
        const maxH = Math.min(cap, Math.max(1, t.height));
        const pixels = Math.min(maxH, maxW / ratio);
        this._target.resize(Math.max(1, Math.round(pixels * ratio)), Math.max(1, Math.round(pixels)));
    }

    destroy (): void {
        this._observer.destroy();
        this._surface.root.node.targetOff(this);
        this._surface.prepareCollect = undefined;
        this._surface.shouldRedraw = undefined;
        this._surface.markDirty = undefined;
        this._surface.mesh = undefined;
        this._renderer.targets.delete(this._target);
        this._mesh.destroy();
        this._material.destroy();
        this._target.destroy();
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
        renderer ??= new UIOffscreenRenderer((cclegacy.director.root as Root).device);
        displays.set(surface, new TextureSurface(surface, renderer));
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
