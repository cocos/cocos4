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

import { USE_WORLD_UI } from './feature';
import { cclegacy, geometry, Mat4, Vec2, Vec3 } from '../../core';
import { ClearFlagBit, SurfaceTransform } from '../../gfx';
import type { Node } from '../../scene-graph/node';
import type { EventTouch } from '../../input/types/event/event-touch';
import type { EventMouse } from '../../input/types/event/event-mouse';
import { InputEventType } from '../../input/types/event-enum';
import type { Touch } from '../../input/types/touch';
import type { RenderScene } from '../../render-scene/core/render-scene';
import type { Model } from '../../render-scene/scene/model';
import { CameraProjection, SkyBoxFlagValue, type Camera } from '../../render-scene/scene/camera';
import type { Root } from '../../root';
import type { NodeEventProcessor } from '../../scene-graph/node-event-processor';
import type { UITransform } from '../framework/ui-transform';
import { classifyWorldNode, worldSurfaceOf, type WorldSurface, surfaceLayer } from './surface';

const inverse = USE_WORLD_UI ? new Mat4() : null!;
const worldMatrix = USE_WORLD_UI ? new Mat4() : null!;
const ray = USE_WORLD_UI ? new geometry.Ray() : null!;
const origin = USE_WORLD_UI ? new Vec3() : null!;
const screen = USE_WORLD_UI ? new Vec2() : null!;
const hit = USE_WORLD_UI ? new Vec3() : null!;
interface Owner {
    camera: Camera;
    windowId: number;
}
interface Capture {
    owners: Map<WorldSurface, Owner>;
    order?: NodeEventProcessor[];
}
const captured = USE_WORLD_UI ? new WeakMap<Touch, Capture>() : null!;
let dispatchTouch: Touch | undefined;

// A ScrollView has already processed this MOVE during capture. Do not send it
// the same MOVE as a target if the child allows the event through.
let movedScrollViews: NodeEventProcessor[] | undefined;

export function alreadyScrolled (processor: NodeEventProcessor): boolean {
    return movedScrollViews?.includes(processor) ?? false;
}

/** Claim the remaining gesture before the child's simulated CANCEL can re-enter input. */
export function captureWorldScroll (event: EventTouch, parent: Node, cancel: EventTouch): boolean {
    const touch = event.touch!;
    const capture = captured.get(touch);
    if (!capture) return true;
    const surface = worldSurfaceOf(parent);
    if (!surface) return true;

    const child = event.target as Node;
    const owner = capture.owners.get(surface);
    if (!owner || owner.windowId !== event.windowId || worldSurfaceOf(child) !== surface
        || !parent.visibleInHierarchy || !parent.activeInHierarchy) return false;
    const from = child.eventProcessor;
    const to = parent.eventProcessor;
    const claim = from._getTouch(touch.getID());
    if (claim?.touch !== touch || claim.state !== 'active') return false;
    const existing = to._getTouch(touch.getID());
    if (existing && (existing.touch !== touch || existing.state !== 'active')) return false;

    from._releaseTouch(claim);
    if (!existing) to._claimTouch(claim).state = 'active';
    cancel.windowId = claim.windowId;
    (movedScrollViews ??= []).push(to);

    // Nested events must see the new owner immediately. The outer MOVE still
    // iterates the original order, including any SCREEN receivers.
    const order = capture.order;
    if (order) {
        const slot = order.indexOf(from);
        if (slot >= 0) {
            const next = order.slice();
            if (next.includes(to)) next.splice(slot, 1);
            else next[slot] = to;
            capture.order = next;
        }
    }
    return true;
}

// Only a shared gesture needs an ordered list. Include any SCREEN receivers that
// allowed the press through before the first world control claimed it.
export function recordSharedClaim (touch: Touch, list: NodeEventProcessor[], index: number): void {
    const capture = captured.get(touch);
    if (!capture || list[index]._getTouch(touch.getID())?.touch !== touch) return;
    if (!capture.order) {
        capture.order = [];
        for (let i = 0; i < index; ++i) {
            if (list[i]._getTouch(touch.getID())?.touch === touch) capture.order.push(list[i]);
        }
    }
    capture.order.push(list[index]);
}

interface DispatchScratch {
    targets: NodeEventProcessor[];
    world: NodeEventProcessor[];
    surfaces: WorldSurface[];
    point: Vec2;
}

interface OrderedTarget {
    processor: NodeEventProcessor;
    offset: number;
    layer: number;
    priority: number;
    hash: number;
    sortDepth: number;
    shaderId: number;
    submitOrder: number;
    depth: number;
}

const scratchStack: DispatchScratch[] = [];
const orderedPool: OrderedTarget[] = [];
const orderedScratch: OrderedTarget[] = [];
let dispatchDepth = 0;

function getDispatchScratch (): DispatchScratch {
    const slot = dispatchDepth > 0 ? dispatchDepth - 1 : 0;
    let scratch = scratchStack[slot];
    if (!scratch) {
        scratch = { targets: [], world: [], surfaces: [], point: new Vec2() };
        scratchStack[slot] = scratch;
    }
    return scratch;
}

function compareOrderedTargets (a: OrderedTarget, b: OrderedTarget): number {
    return (a.layer !== b.layer ? b.layer - a.layer
        : (b.priority - a.priority)
        || (b.hash - a.hash)
        || (a.sortDepth !== b.sortDepth ? a.sortDepth - b.sortDepth : 0)
        || (b.shaderId - a.shaderId)
        || (b.submitOrder - a.submitOrder)
        || (a.depth - b.depth)
        || (a.offset - b.offset));
}

export function withWorldPointer (event: EventTouch | undefined, dispatch: () => boolean): boolean {
    const previous = dispatchTouch;
    const previousHits = dispatchHits;
    const previousScrollViews = movedScrollViews;
    movedScrollViews = undefined;
    const touch = event?.touch ?? undefined;
    const type = event?.type;
    const ending = type === InputEventType.TOUCH_END || type === InputEventType.TOUCH_CANCEL;
    const current = touch && ending ? captured.get(touch) : undefined;
    if (touch && type === InputEventType.TOUCH_START) captured.delete(touch);
    dispatchTouch = touch;
    dispatchHits = undefined;
    const slot = dispatchDepth++;
    try {
        return dispatch();
    } finally {
        --dispatchDepth;
        const scratch = scratchStack[slot];
        if (scratch) {
            scratch.targets.length = 0;
            scratch.world.length = 0;
            scratch.surfaces.length = 0;
        }
        dispatchTouch = previous;
        dispatchHits = previousHits;
        movedScrollViews = previousScrollViews;
        // Keep the viewer through END/CANCEL callbacks. A nested START may have replaced it.
        if (touch && current && captured.get(touch) === current) captured.delete(touch);
    }
}

function coversPoint (camera: Camera, point: Vec2, windowId: number): boolean {
    if (!camera.enabled || !camera.window?.swapchain || camera.systemWindowId !== windowId) return false;
    const rect = camera.viewport;
    let vx = rect.x;
    let vy = rect.y;
    let vw = rect.width;
    let vh = rect.height;
    // Recover the oriented viewport from the pre-rotated swapchain rect so it matches screenPointToRay.
    switch (camera.window.swapchain.surfaceTransform) {
    case SurfaceTransform.ROTATE_90:
        vx = rect.y;
        vy = 1 - rect.x - rect.width;
        vw = rect.height;
        vh = rect.width;
        break;
    case SurfaceTransform.ROTATE_180:
        vx = 1 - rect.x - rect.width;
        vy = 1 - rect.y - rect.height;
        break;
    case SurfaceTransform.ROTATE_270:
        vx = 1 - rect.y - rect.height;
        vy = rect.x;
        vw = rect.height;
        vh = rect.width;
        break;
    default:
    }
    const x = point.x / camera.width;
    const y = point.y / camera.height;
    return x >= vx && y >= vy && x <= vx + vw && y <= vy + vh;
}

// Ordered from topmost (rendered last) to bottommost contributing camera at this point.
// Match Root's window camera extraction order before stable priority sorting so equal priorities agree with rendering.
// World surfaces disable depth writes, so a later camera draws over earlier ones even under DONT_CLEAR.
function compositedCameras (scene: RenderScene, point: Vec2, windowId: number): Camera[] {
    const covering: Camera[] = [];
    const windows = (cclegacy.director.root as Root | null)?.windows;
    if (windows?.length) {
        for (const window of windows) {
            if (!window.swapchain) continue;
            for (const camera of window.cameras) {
                if (camera.scene === scene && coversPoint(camera, point, windowId)) covering.push(camera);
            }
        }
    }
    if (!covering.length) {
        for (const camera of scene.cameras) {
            if (coversPoint(camera, point, windowId)) covering.push(camera);
        }
    }
    if (covering.length > 1) covering.sort((a, b) => a.priority - b.priority);
    const contributing: Camera[] = [];
    const opaqueClear = ClearFlagBit.COLOR | SkyBoxFlagValue.VALUE;
    for (let i = covering.length - 1; i >= 0; --i) {
        const camera = covering[i];
        contributing.push(camera);
        if (camera.clearFlag & opaqueClear) break;
    }
    return contributing;
}

export function inputCamera (surface: WorldSurface, point: Vec2, windowId: number): Camera | null {
    const scene = surface.root.node.scene?.renderScene;
    if (!scene) return null;
    const mask = surfaceLayer(surface.root.node);
    for (const camera of compositedCameras(scene, point, windowId)) {
        if (camera.visibility & mask) return camera;
    }
    return null;
}

/** Distance along a world ray to the node's local XY plane (immune to scale.z = 0, rejects collapsed XY). */
export function intersectPanel (node: Node, r: geometry.Ray, out: Vec3): number {
    const m = node.worldMatrix;
    const ux = m.m00;
    const uy = m.m01;
    const uz = m.m02;
    const vx = m.m04;
    const vy = m.m05;
    const vz = m.m06;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const area = Math.hypot(ux, uy, uz) * Math.hypot(vx, vy, vz);
    const nLen = Math.hypot(nx, ny, nz);
    if (!(nLen > 1e-10 * area)) return -1;
    const denom = nx * r.d.x + ny * r.d.y + nz * r.d.z;
    const rayLen = Vec3.len(r.d);
    if (!(Math.abs(denom) > 1e-7 * nLen * rayLen)) return -1;
    const t = (nx * (m.m12 - r.o.x) + ny * (m.m13 - r.o.y) + nz * (m.m14 - r.o.z)) / denom;
    if (!Number.isFinite(t)) return -1;
    if (t >= 0) Vec3.scaleAndAdd(out, r.o, r.d, t);
    return t;
}

interface PanelHit {
    camera: Camera | null;
    position: Vec3;
    depth: number;
    layer: number;
    priority: number;
    hash: number;
    sortDepth: number;
    shaderId: number;
    submitOrder: number;
}

interface DispatchHits {
    point: Vec2;
    windowId: number;
    firstWorld: number;
    surfaces: WorldSurface[];
    panels?: Map<WorldSurface, PanelHit>;
    cameras?: Camera[];
    models?: readonly Model[];
    scene?: RenderScene;
}

let dispatchHits: DispatchHits | undefined;

// Listeners can move a panel, change cameras or dispatch another input event.
export function clearWorldHits (): void {
    if (dispatchHits) {
        dispatchHits.panels = undefined;
        dispatchHits.cameras = undefined;
        dispatchHits.models = undefined;
        dispatchHits.scene = undefined;
        dispatchHits.surfaces.length = 0;
    }
}

/** Project a world point onto the node's local XY plane using its world X/Y axes (immune to scale.z = 0, supports UISkew). */
export function worldToNodeLocal (node: Node, worldPoint: Vec3, out: Vec3): boolean {
    node.getWorldMatrix(worldMatrix);
    const ux = worldMatrix.m00;
    const uy = worldMatrix.m01;
    const uz = worldMatrix.m02;
    const vx = worldMatrix.m04;
    const vy = worldMatrix.m05;
    const vz = worldMatrix.m06;
    const a = ux * ux + uy * uy + uz * uz;
    const b = ux * vx + uy * vy + uz * vz;
    const c = vx * vx + vy * vy + vz * vz;
    const det = a * c - b * b;
    if (!a || !c || det <= 1e-20 * a * c) return false;
    const dx = worldPoint.x - worldMatrix.m12;
    const dy = worldPoint.y - worldMatrix.m13;
    const dz = worldPoint.z - worldMatrix.m14;
    const ud = ux * dx + uy * dy + uz * dz;
    const vd = vx * dx + vy * dy + vz * dz;
    const lx = (c * ud - b * vd) / det;
    const ly = (a * vd - b * ud) / det;
    if (!Number.isFinite(lx) || !Number.isFinite(ly)) return false;
    out.set(lx, ly, 0);
    return true;
}

export function insideWorldRect (transform: UITransform, position: Vec3): boolean {
    if (!worldToNodeLocal(transform.node, position, origin)) return false;
    const x = origin.x + transform.anchorX * transform.width;
    const y = origin.y + transform.anchorY * transform.height;
    return x >= 0 && y >= 0 && x <= transform.width && y <= transform.height;
}

function testPanelCamera (surface: WorldSurface, camera: Camera, point: Vec2, out: Vec3): number {
    camera.screenPointToRay(ray, point.x, point.y);
    const t = intersectPanel(surface.root.node, ray, out);
    if (t < 0) return -1;
    Vec3.subtract(origin, out, camera.position);
    const z = Vec3.dot(origin, camera.forward);
    if (z < camera.nearClip || z > camera.farClip) return -1;
    return insideWorldRect(surface.root.node._getUITransformComp()!, out) ? t : -1;
}

function setPanelSortOrder (surface: WorldSurface, camera: Camera, models: readonly Model[] | undefined, result: PanelHit): void {
    const model = surface.mesh?.renderer?.model;
    if (model) {
        const transform = model.transform;
        if (transform && (transform.hasChangedFlags || transform.isTransformDirty())) {
            model.updateWorldBound();
        }
        result.priority = model.priority;
        result.submitOrder = models ? models.indexOf(model) : -1;
        const subModel = model.subModels[0];
        if (subModel) {
            const passes = subModel.passes;
            let passIdx = 0;
            for (let i = 0; i < passes.length; ++i) {
                if (passes[i]?.blendState?.targets?.[0]?.blend) {
                    passIdx = i;
                    break;
                }
            }
            const pass = passes[passIdx];
            result.hash = pass ? (((pass.priority as number) << 16) | ((subModel.priority as number) << 8) | passIdx) : 0;
            result.shaderId = subModel.shaders[passIdx]?.typedID ?? 0;
        }
        const center = model.worldBounds ? model.worldBounds.center : (model.node?.worldPosition ?? surface.root.node.worldPosition);
        Vec3.subtract(origin, center, camera.position);
        result.sortDepth = Vec3.dot(origin, camera.forward);
        return;
    }
    const rootNode = surface.root.node;
    const rect = rootNode._getUITransformComp();
    if (rect) {
        origin.set((0.5 - rect.anchorX) * rect.width, (0.5 - rect.anchorY) * rect.height, 0);
        Vec3.transformMat4(origin, origin, rootNode.worldMatrix);
    } else {
        origin.set(rootNode.worldPosition);
    }
    Vec3.subtract(origin, origin, camera.position);
    result.sortDepth = Vec3.dot(origin, camera.forward);
}

export function panelHit (surface: WorldSurface, point: Vec2, windowId: number): PanelHit {
    const cache = dispatchHits?.windowId === windowId && dispatchHits.point.x === point.x
        && dispatchHits.point.y === point.y ? dispatchHits : undefined;
    const previous = cache?.panels?.get(surface);
    if (previous) return previous;
    const result: PanelHit = {
        camera: null,
        position: new Vec3(),
        depth: -1,
        layer: -1,
        priority: 0,
        hash: 0,
        sortDepth: Infinity,
        shaderId: 0,
        submitOrder: -1,
    };
    cache?.panels?.set(surface, result);
    if (surface.mesh && !surface.mesh.renderer) return result;
    const scene = surface.root.node.scene?.renderScene;
    if (!scene) return result;
    const capturedCamera = dispatchTouch && captured.get(dispatchTouch)?.owners.get(surface)?.camera;
    if (capturedCamera) {
        if (capturedCamera.scene === scene && coversPoint(capturedCamera, point, windowId)) {
            const t = testPanelCamera(surface, capturedCamera, point, result.position);
            if (t >= 0) {
                result.camera = capturedCamera;
                result.depth = t;
            }
        }
        return result;
    }
    let cameras: Camera[];
    let models: readonly Model[];
    if (cache) {
        if (!cache.cameras || cache.scene !== scene) {
            cache.scene = scene;
            cache.cameras = compositedCameras(scene, point, windowId);
            cache.models = scene.models;
        }
        cameras = cache.cameras;
        models = cache.models ?? (cache.models = scene.models);
    } else {
        cameras = compositedCameras(scene, point, windowId);
        models = scene.models;
    }
    const mask = surfaceLayer(surface.root.node);
    for (let i = 0; i < cameras.length; ++i) {
        const camera = cameras[i];
        if (!(camera.visibility & mask)) continue;
        const t = testPanelCamera(surface, camera, point, result.position);
        if (t >= 0) {
            result.camera = camera;
            result.depth = t;
            result.layer = cameras.length - 1 - i;
            setPanelSortOrder(surface, camera, models, result);
            break;
        }
    }
    return result;
}

export function captureWorldTouch (node: Node, point: Vec2, windowId: number, touch: Touch): void {
    const surface = worldSurfaceOf(node);
    const camera = surface && (dispatchHits?.panels?.get(surface)?.camera
        ?? panelHit(surface, point, windowId).camera
        ?? inputCamera(surface, point, windowId));
    clearWorldHits();
    if (!surface || !camera) return;
    let owners = captured.get(touch)?.owners;
    if (!owners) {
        owners = new Map<WorldSurface, Owner>();
        captured.set(touch, { owners });
    }
    if (!owners.has(surface)) owners.set(surface, { camera, windowId });
}

// Projection, unlike picking, must also work outside the captured panel.
function projectToPanel (surface: WorldSurface, camera: Camera, point: Vec2, out: Vec3): boolean {
    camera.screenPointToRay(ray, point.x, point.y);
    return intersectPanel(surface.root.node, ray, out) >= 0;
}

function isScreenUICamera (camera: Camera | null | undefined, scene: RenderScene, windowId: number): camera is Camera {
    return !!camera && camera.enabled && camera.scene === scene
        && !!camera.window?.swapchain && camera.systemWindowId === windowId
        && camera.projectionType === CameraProjection.ORTHO
        && camera.width > 0 && camera.height > 0;
}

function screenCameraFor (
    node: Node,
    root: Node | undefined,
    point: Vec2,
    windowId: number,
    preferred?: Camera | null,
): Camera | null {
    const scene = node.scene?.renderScene;
    if (!scene) return null;
    const mask = node.layer || root?.layer || 0;
    const preferredValid = isScreenUICamera(preferred, scene, windowId);
    if (preferredValid && (preferred.visibility & mask) && coversPoint(preferred, point, windowId)) return preferred;
    const cameras = compositedCameras(scene, point, windowId);
    for (let i = 0; i < cameras.length; ++i) {
        const camera = cameras[i];
        if (isScreenUICamera(camera, scene, windowId) && (camera.visibility & mask)) return camera;
    }
    if (preferredValid && (!root || (preferred.visibility & root.layer))) return preferred;
    return null;
}

export function pointerLocalPosition (
    event: EventTouch | EventMouse,
    node: Node,
    surface: WorldSurface | undefined,
    out: Vec2,
    screenCamera?: Camera | null,
    root?: Node,
): boolean {
    const touch = 'touch' in event ? event.touch : undefined;
    if (touch === null) return false;
    if (surface) {
        event.getLocation(screen);
        const owner = touch && captured.get(touch)?.owners.get(surface);
        if (owner && owner.windowId !== event.windowId) return false;
        const camera = owner ? owner.camera
            : (panelHit(surface, screen, event.windowId).camera ?? inputCamera(surface, screen, event.windowId));
        if (!camera || camera.scene !== node.scene?.renderScene || !projectToPanel(surface, camera, screen, hit)) return false;
        if (!worldToNodeLocal(node, hit, hit)) return false;
    } else {
        event.getLocation(screen);
        const screenCam = screenCameraFor(node, root, screen, event.windowId, screenCamera);
        if (screenCam) {
            hit.set(screen.x, screen.y, 0);
            screenCam.screenToWorld(hit, hit);
            hit.z = 0;
        } else {
            event.getUILocation(screen);
            hit.set(screen.x, screen.y, 0);
        }
        node.getWorldMatrix(worldMatrix);
        const volume = Math.hypot(worldMatrix.m00, worldMatrix.m01, worldMatrix.m02)
            * Math.hypot(worldMatrix.m04, worldMatrix.m05, worldMatrix.m06)
            * Math.hypot(worldMatrix.m08, worldMatrix.m09, worldMatrix.m10);
        if (!(Math.abs(Mat4.determinant(worldMatrix)) > 1e-10 * volume)) return false;
        Mat4.invert(inverse, worldMatrix);
        Vec3.transformMat4(hit, hit, inverse);
        if (!Number.isFinite(hit.x) || !Number.isFinite(hit.y)) return false;
    }
    out.set(hit.x, hit.y);
    return true;
}

export function worldTouchLocal (node: Node, touch: Touch, sample: 'current' | 'previous' | 'start', out: Vec3): boolean {
    const surface = worldSurfaceOf(node);
    if (!surface) return false;
    const camera = captured.get(touch)?.owners.get(surface)?.camera;
    if (!camera || camera.scene !== node.scene?.renderScene) return false;
    if (sample === 'previous') touch.getPreviousLocation(screen);
    else if (sample === 'start') touch.getStartLocation(screen);
    else touch.getLocation(screen);
    if (!projectToPanel(surface, camera, screen, hit)) return false;
    return worldToNodeLocal(node, hit, out);
}

// Keep the HUD in its existing order. Do no ray or sort work if it consumes the event.
export function worldTargets (list: NodeEventProcessor[], event: EventTouch | EventMouse): NodeEventProcessor[] {
    const touch = 'touch' in event;
    if (touch && event.type !== (InputEventType.TOUCH_START as string)) return captured.get(event.touch!)?.order ?? list;
    if (event.type === InputEventType.MOUSE_LEAVE || event.type === InputEventType.MOUSE_ENTER) return list;
    const scratch = getDispatchScratch();
    const targets = scratch.targets;
    const world = scratch.world;
    const surfaces = scratch.surfaces;
    targets.length = 0;
    world.length = 0;
    surfaces.length = 0;
    for (let i = 0; i < list.length; ++i) {
        const processor = list[i];
        if (!processor.isEnabled || !(touch ? processor.shouldHandleEventTouch : processor.shouldHandleEventMouse)) continue;
        const owner = classifyWorldNode(processor.node);
        if (owner) {
            world.push(processor);
            surfaces.push(owner);
        } else if (owner === undefined) {
            targets.push(processor);
        }
    }
    if (!world.length) return targets;
    const firstWorld = targets.length;
    for (let i = 0; i < world.length; ++i) targets.push(world[i]);
    world.length = 0;
    event.getLocation(scratch.point);
    dispatchHits = { point: scratch.point, windowId: event.windowId, firstWorld, surfaces };
    return targets;
}

export function prepareWorldTarget (list: NodeEventProcessor[], index: number): void {
    if (!dispatchHits || index < dispatchHits.firstWorld) return;
    dispatchHits.panels ??= new Map();
    if (index !== dispatchHits.firstWorld || index + 1 === list.length) return;
    const { point, windowId, surfaces } = dispatchHits;
    // One plane cannot change the UI order. The first hit test will compute its ray.
    if (surfaces.length && surfaces.every((surface) => surface === surfaces[0])) return;
    const count = list.length - index;
    orderedScratch.length = count;
    for (let i = 0; i < count; ++i) {
        const processor = list[index + i];
        const surface = surfaces[i] ?? worldSurfaceOf(processor.node);
        let entry = orderedPool[i];
        if (!entry) {
            entry = {
                processor,
                offset: 0,
                layer: 0,
                priority: 0,
                hash: 0,
                sortDepth: 0,
                shaderId: 0,
                submitOrder: -1,
                depth: 0,
            };
            orderedPool[i] = entry;
        }
        entry.processor = processor;
        entry.offset = index + i;
        if (!surface) {
            entry.layer = Infinity;
            entry.priority = 0;
            entry.hash = 0;
            entry.sortDepth = -Infinity;
            entry.shaderId = 0;
            entry.submitOrder = -1;
            entry.depth = 0;
        } else {
            const result = panelHit(surface, point, windowId);
            entry.layer = result.layer;
            entry.priority = result.priority;
            entry.hash = result.hash;
            entry.sortDepth = result.sortDepth;
            entry.shaderId = result.shaderId;
            entry.submitOrder = result.submitOrder;
            entry.depth = result.depth;
        }
        orderedScratch[i] = entry;
    }
    // Match transparent queue draw order (last drawn wins because depth writes are disabled).
    orderedScratch.sort(compareOrderedTargets);
    for (let i = 0; i < count; ++i) {
        list[index + i] = orderedScratch[i].processor;
        orderedScratch[i].processor = null!;
    }
    orderedScratch.length = 0;
}
