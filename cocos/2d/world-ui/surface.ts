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
import { cclegacy, geometry, getError } from '../../core';
import { Layers } from '../../scene-graph/layers';
import type { Node } from '../../scene-graph/node';
import type { RenderScene } from '../../render-scene/core/render-scene';
import type { Root } from '../../root';
import type { NativeBatcher2d } from '../renderer/native-2d';
import type { CanvasRoot } from './canvas-root';
import type { SurfaceMesh } from './surface-mesh';

export function surfaceLayer (node: Node): number {
    // UI layers belong to HUD cameras. A world surface uses the scene layer by default.
    return node.layer === Layers.Enum.UI_2D || node.layer === Layers.Enum.UI_3D ? Layers.Enum.DEFAULT : node.layer;
}

export interface WorldSurface {
    root: CanvasRoot;
    content: RenderScene;
    mesh?: SurfaceMesh;
    prepareCollect?: (restored: boolean) => void;
    shouldRedraw?: () => boolean;
    markDirty?: () => void;
    skippedCollect?: boolean;
    detaching?: boolean;
}
export interface SurfaceRenderer {
    attach(surface: WorldSurface): void;
    detach(surface: WorldSurface): void;
    hasNativeBinding?(nativeObj: NativeBatcher2d): boolean;
}
let cancelTouches: ((root: Node) => void) | undefined;

export function setWorldTouchCancel (cancel: (root: Node) => void): void {
    cancelTouches = cancel;
}

let renderer: SurfaceRenderer | undefined;
let surfaces: Map<Node, WorldSurface> | undefined;
let worldRoots: Set<Node> | undefined;

export function installSurfaceRenderer (implementation: SurfaceRenderer): void {
    renderer = implementation;
}

export function setWorldRoot (node: Node | null | undefined, enabled: boolean): void {
    if (!node) return;
    if (enabled) {
        (worldRoots ??= new Set()).add(node);
    } else if (worldRoots) {
        worldRoots.delete(node);
        if (!worldRoots.size) worldRoots = undefined;
    }
}

export function isInWorldCanvas (node: Node): boolean {
    if (!worldRoots) return false;
    for (let parent: Node | null = node; parent; parent = parent.parent) {
        if (worldRoots.has(parent)) return true;
    }
    return false;
}

export function worldSurfaceOf (node: Node): WorldSurface | undefined {
    if (!surfaces) return undefined;
    for (let parent: Node | null = node; parent; parent = parent.parent) {
        const surface = surfaces.get(parent);
        if (surface) return surface;
    }
    return undefined;
}

/**
 * Single ancestor walk for input classification: returns the owning active WorldSurface,
 * `null` if inside a disabled WORLD Canvas, or `undefined` for ordinary screen/HUD UI.
 */
export function classifyWorldNode (node: Node): WorldSurface | null | undefined {
    if (!surfaces && !worldRoots) return undefined;
    for (let parent: Node | null = node; parent; parent = parent.parent) {
        const surface = surfaces?.get(parent);
        if (surface) return surface;
        if (worldRoots?.has(parent)) return null;
    }
    return undefined;
}

export function hasWorldSurfaces (): boolean { return surfaces !== undefined; }

export function worldSurfaceOfRoot (node: Node): WorldSurface | undefined {
    return surfaces?.get(node);
}

export function markWorldSurfaceDirty (node: Node): void {
    surfaces?.get(node)?.markDirty?.();
}

/** A depth-only camera may be attached before or after its first world Canvas. */
export function hasWorldCanvasInView (scene: RenderScene | null, visibility: number): boolean {
    if (!scene || !surfaces) return false;
    for (const surface of surfaces.values()) {
        if (surface.root.node.scene?.renderScene === scene && (surfaceLayer(surface.root.node) & visibility)) return true;
    }
    return false;
}

export function isWorldSurfaceVisible (surface: WorldSurface): boolean {
    const model = surface.mesh?.renderer?.model;
    if (!model) return !surface.mesh || Boolean(surface.mesh.renderer);
    if (!model.enabled) return false;
    const hostScene = surface.root.node.scene?.renderScene;
    if (!hostScene) return false;

    const transform = model.transform;
    if (transform && (transform.hasChangedFlags || transform.isTransformDirty())) {
        model.updateWorldBound();
    }
    const bounds = model.worldBounds;

    const root = cclegacy.director.root as Root | null;
    const frameCameras = root?.cameraList;
    let useFrameCameras = false;
    if (frameCameras && frameCameras.length > 0) {
        for (let i = 0; i < frameCameras.length; ++i) {
            if (frameCameras[i].scene === hostScene) {
                useFrameCameras = true;
                break;
            }
        }
    }

    const cameras = useFrameCameras ? frameCameras! : hostScene.cameras;
    if (!cameras.length) return true;

    for (let i = 0; i < cameras.length; ++i) {
        const camera = cameras[i];
        if (!camera.enabled || camera.scene !== hostScene) continue;
        if (!useFrameCameras) camera.update();
        const visibility = camera.visibility;
        if (!((model.node && ((visibility & model.node.layer) === model.node.layer))
            || (visibility & model.visFlags))) {
            continue;
        }
        if (!bounds || geometry.intersect.aabbFrustum(bounds, camera.frustum)) {
            return true;
        }
    }
    return false;
}

function prepareSurface (surface: WorldSurface): boolean {
    const visible = surface.root.node.visibleInHierarchy;
    const changed = surface.mesh?.setVisible(visible);
    if (!visible) return false;
    surface.prepareCollect?.(!!changed);
    return true;
}

// Freeze RT versions before native collection, using the same root registry as Direct.
export function prepareNativeWorldSurfaces (): void {
    if (!surfaces) return;
    for (const surface of surfaces.values()) {
        surface.skippedCollect = !prepareSurface(surface);
    }
}

export function shouldCollectWorldSurface (surface: WorldSurface): boolean {
    if (!prepareSurface(surface) || !isWorldSurfaceVisible(surface)) return false;
    return surface.shouldRedraw ? surface.shouldRedraw() : true;
}

export function attachSurface (root: CanvasRoot): void {
    const existing = surfaces?.get(root.node);
    if (existing && !existing.detaching) return;
    if (JSB) {
        const nativeObj = (cclegacy.director.root as Root).batcher2D.nativeObj;
        if (!nativeObj.setRootRenderScene || (renderer?.hasNativeBinding && !renderer.hasNativeBinding(nativeObj))) {
            throw new Error(getError(9018));
        }
    }
    const content = (cclegacy.director.root as Root).createScene({ name: root.node.name });
    const surface: WorldSurface = { root, content };
    (surfaces ??= new Map()).set(root.node, surface);
    root._sceneGetter = (): RenderScene => content;
    if (JSB) cclegacy.director.root.batcher2D.nativeObj.setRootRenderScene(root.node, content);
    try {
        renderer?.attach(surface);
    } catch (err) {
        if (surfaces?.get(root.node) === surface) {
            if (JSB) cclegacy.director.root.batcher2D.nativeObj.setRootRenderScene(root.node, null);
            root._sceneGetter = null;
            surfaces.delete(root.node);
            if (!surfaces.size) surfaces = undefined;
        }
        cclegacy.director.root.destroyScene(content);
        throw err;
    }
}

export function detachSurface (root: CanvasRoot): void {
    const surface = surfaces?.get(root.node);
    if (!surface || surface.detaching) return;
    surface.detaching = true;
    try {
        cancelTouches?.(root.node);
    } finally {
        renderer?.detach(surface);
        if (surfaces?.get(root.node) === surface) {
            if (JSB) cclegacy.director.root.batcher2D.nativeObj.setRootRenderScene(root.node, null);
            root._sceneGetter = null;
            surfaces.delete(root.node);
            if (!surfaces.size) surfaces = undefined;
        }
        cclegacy.director.root.destroyScene(surface.content);
    }
}
