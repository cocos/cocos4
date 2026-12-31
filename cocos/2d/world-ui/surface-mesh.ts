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

import { CCObjectFlags } from '../../core';
import { Node } from '../../scene-graph/node';
import { NodeEventType } from '../../scene-graph/node-event';
import { MeshRenderer } from '../../3d/framework/mesh-renderer';
import { createMesh } from '../../3d/misc/create-mesh';
import quad from '../../primitive/quad';
import type { Material } from '../../asset/assets/material';
import type { SubModel } from '../../render-scene/scene/submodel';
import type { CanvasRoot } from './canvas-root';

import { surfaceLayer } from './surface';

const DYING_FLAGS = CCObjectFlags.Destroying | CCObjectFlags.ToDestroy;
const SURFACE_NODE_NAME = 'World UI surface';
const SURFACE_FLAGS = CCObjectFlags.DontSave | CCObjectFlags.HideInHierarchy;
const liveCarriers = new WeakSet<Node>();

// instantiate(livePanel) copies DontSave | HideInHierarchy runtime carriers along with
// their MeshRenderer. Discard any cloned carrier not owned by an active SurfaceMesh.
export function purgeClonedSurfaces (root: Node | null | undefined, owned?: Node): void {
    if (!root?.isValid) return;
    const children = root.children;
    for (let i = children.length - 1; i >= 0; --i) {
        const child = children[i];
        if (!child || child === owned || liveCarriers.has(child)) continue;
        if (child.name !== SURFACE_NODE_NAME || (child._objFlags & SURFACE_FLAGS) !== SURFACE_FLAGS) continue;
        if (child.children.length !== 0 || child.components.length !== 1) continue;
        const renderer = child.getComponent(MeshRenderer);
        if (!renderer) continue;
        renderer._detachFromScene();
        renderer.enabled = false;
        child.parent = null;
        child.active = false;
        child.destroy();
    }
}

export interface SurfaceMeshHooks {
    onAttached?(marker: SubModel): void;
    onDetached?(marker: SubModel): void;
}

export class SurfaceMesh {
    public node!: Node;
    public renderer!: MeshRenderer;
    private readonly _mesh = createMesh(quad());
    private _visible = true;
    private _rendererEnabled = true;
    private _marker: SubModel | null = null;
    private _destroying = false;
    private _destroyed = false;

    constructor (
        private readonly _canvas: CanvasRoot,
        private readonly _material: Material,
        private readonly _hooks?: SurfaceMeshHooks,
    ) {
        for (const event of [NodeEventType.SIZE_CHANGED, NodeEventType.ANCHOR_CHANGED, NodeEventType.LAYER_CHANGED]) {
            _canvas.node.on(event, this.sync, this);
        }
        try {
            this._attach();
        } catch (err) {
            this.destroy();
            throw err;
        }
    }

    private _attach (): void {
        purgeClonedSurfaces(this._canvas.node);
        const node = new Node(SURFACE_NODE_NAME);
        node._objFlags |= SURFACE_FLAGS;
        liveCarriers.add(node);
        // Assign before parenting so RTContentObserver recognizes and skips this carrier node.
        this.node = node;
        let renderer: MeshRenderer | null = null;
        try {
            node.parent = this._canvas.node;
            renderer = node.addComponent(MeshRenderer)!;
            this.renderer = renderer;
            renderer.setSharedMaterial(this._material, 0);
            renderer.mesh = this._mesh;
            this.sync();
            const model = renderer.model;
            if (model) {
                model.enabled = this._visible;
                model.updateWorldBound();
            }
            if (!this._rendererEnabled) renderer.enabled = false;
            const marker = model?.subModels[0] ?? null;
            if (marker) {
                this._hooks?.onAttached?.(marker);
                this._marker = marker;
            }
            node.on(NodeEventType.NODE_DESTROYED, this._onNodeDestroyed, this);
        } catch (err) {
            const prevDestroying = this._destroying;
            this._destroying = true;
            try {
                this._detachMarker();
                liveCarriers.delete(node);
                node.off(NodeEventType.NODE_DESTROYED, this._onNodeDestroyed, this);
                if (renderer?.isValid) {
                    renderer._detachFromScene();
                    renderer.enabled = false;
                    const subModels = renderer.model?.subModels;
                    if (subModels) {
                        for (let i = subModels.length - 1; i >= 0; --i) {
                            const sub = subModels[i];
                            const ds = sub.descriptorSet as { destroy(): void } | null;
                            const ia = sub.inputAssembler as { destroy(): void } | null;
                            if (!ds || !ia) {
                                ds?.destroy();
                                ia?.destroy();
                                sub.worldBoundDescriptorSet?.destroy();
                                subModels.splice(i, 1);
                            }
                        }
                    }
                }
                if (node.isValid) {
                    node.parent = null;
                    node.active = false;
                    node.destroy();
                }
                if (this.node === node) this.node = null!;
                if (this.renderer === renderer) this.renderer = null!;
            } finally {
                this._destroying = prevDestroying;
            }
            throw err;
        }
    }

    private _detachMarker (): void {
        if (!this._marker) return;
        const marker = this._marker;
        this._marker = null;
        this._hooks?.onDetached?.(marker);
    }

    // NODE_DESTROYED fires during deferred destruction before parent child removal.
    // Only unregister here; later updates retry attachment via ensureAttached().
    private _onNodeDestroyed (destroyedNode: Node): void {
        if (destroyedNode !== this.node) return;
        liveCarriers.delete(destroyedNode);
        this._detachMarker();
        this.node = null!;
        this.renderer = null!;
    }

    public ensureAttached (): boolean {
        if (this._destroyed || this._destroying) return false;
        const host = this._canvas.node;
        if (!this._canvas.isValid || !host?.isValid || (host._objFlags & DYING_FLAGS)) return false;
        if (!this.node?.isValid || (this.node._objFlags & DYING_FLAGS)) {
            const oldNode = this.node;
            this._detachMarker();
            if (oldNode) {
                liveCarriers.delete(oldNode);
                if (oldNode.isValid) oldNode.off(NodeEventType.NODE_DESTROYED, this._onNodeDestroyed, this);
            }
            if (this.renderer?.isValid) {
                this.renderer._detachFromScene();
                this.renderer.enabled = false;
            }
            this.node = null!;
            this.renderer = null!;
            try {
                this._attach();
                return true;
            } catch {
                return false;
            }
        }
        if (this.node.parent !== host) {
            this.node.parent = host;
            this.sync();
            const model = this.renderer?.model;
            if (model) {
                model.enabled = this._visible;
                model.updateWorldBound();
            }
            return true;
        }
        return false;
    }

    // Node.visible does not affect MeshRenderer. Keep the carrier and its
    // submodel alive; RT projection validity separately controls renderer.enabled.
    public setVisible (visible: boolean): boolean {
        this.ensureAttached();
        if (visible === this._visible) return false;
        this._visible = visible;
        const model = this.renderer?.model;
        if (model) model.enabled = visible;
        return true;
    }

    public setEnabled (enabled: boolean): void {
        this._rendererEnabled = enabled;
        if (this.renderer?.isValid) this.renderer.enabled = enabled;
    }

    private sync (): void {
        if (!this.node?.isValid) return;
        const t = this._canvas.node._getUITransformComp()!;
        this.node.setPosition((0.5 - t.anchorX) * t.width, (0.5 - t.anchorY) * t.height, 0);
        this.node.setScale(t.width, t.height, 1);
        this.node.layer = surfaceLayer(this._canvas.node);
        if (this.renderer?.isValid) this.renderer.visibility = this.node.layer;
    }

    destroy (): void {
        if (this._destroyed) return;
        this._destroying = true;
        this._destroyed = true;
        this._canvas.node.targetOff(this);
        this._detachMarker();
        if (this.node?.isValid) {
            liveCarriers.delete(this.node);
            this.node.off(NodeEventType.NODE_DESTROYED, this._onNodeDestroyed, this);
            if (this.renderer?.isValid) {
                this.renderer._detachFromScene();
                this.renderer.enabled = false;
            }
            this.node.destroy();
        }
        this._mesh.destroy();
        this._destroying = false;
    }
}
