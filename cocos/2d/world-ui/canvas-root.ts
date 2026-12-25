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

import { ccclass, serializable, type } from 'cc.decorator';
import { EDITOR_NOT_IN_PREVIEW } from 'internal:constants';
import { Enum, CCObjectFlags, cclegacy, Quat, Size, Vec2, Vec3 } from '../../core';
import type { EventMouse, EventTouch } from '../../input/types';
import { Node } from '../../scene-graph/node';
import { PropertyOverrideInfo, TargetInfo } from '../../scene-graph/prefab/prefab-info';
import { Camera } from '../../misc/camera-component';
import { view } from '../../ui/view';
import type { Widget } from '../../ui/widget';
import { RenderRoot2D } from '../framework/render-root-2d';
import { attachSurface, detachSurface, markWorldSurfaceDirty, setWorldRoot, surfaceLayer, worldSurfaceOfRoot } from './surface';
import { pointerLocalPosition } from './picking';

/**
 * @en Coordinate space in which a Canvas renders and receives pointer input.
 * @zh Canvas 渲染与接收指针输入所处的坐标空间。
 */
export enum CanvasSpace {
    /**
     * @en Screen overlay space aligned with the viewport.
     * @zh 与屏幕视口对齐的二维叠加空间。
     */
    SCREEN = 0,
    /**
     * @en 3D world space positioned by the Canvas node transform.
     * @zh 由 Canvas 节点三维变换定位的世界空间。
     */
    WORLD = 1,
}
Enum(CanvasSpace);

const enum Suspended {
    NONE = 0,
    WIDGET = 1,
    CAMERA = 2,
}

// The inspector records the Canvas property, but switching spaces can also
// change the prefab root and its UITransform without editing their inspectors.
function recordPrefabLayout (node: Node, before: CanvasLayout): void {
    const info = node.prefab;
    if (info?.root !== node || !info.instance) return;
    const instance = info.instance;
    const record = (id: string, key: string, value: Vec3 | Quat | Size | Vec2): void => {
        const localID = [id];
        const path = [key];
        let override = instance.findPropertyOverride(localID, path);
        if (!override) {
            override = new PropertyOverrideInfo();
            override.targetInfo = new TargetInfo();
            override.targetInfo.localID = localID;
            override.propertyPath = path;
            instance.propertyOverrides.push(override);
        }
        override.value = value;
    };
    if (!before.position.equals(node.position)) record(info.fileId, '_lpos', node.getPosition());
    if (!before.scale.equals(node.scale)) record(info.fileId, '_lscale', node.getScale());
    if (!before.rotation.equals(node.rotation)) {
        record(info.fileId, '_lrot', node.getRotation());
        record(info.fileId, '_euler', node.eulerAngles.clone());
    }
    const rect = node._getUITransformComp()!;
    const id = rect.__prefab?.fileId;
    if (!id) return;
    if (!before.size.equals(rect.contentSize)) record(id, '_contentSize', rect.contentSize.clone());
    if (!before.anchor.equals(rect.anchorPoint)) record(id, '_anchorPoint', rect.anchorPoint.clone());
}

@ccclass('cc.internal.CanvasLayout')
class CanvasLayout {
    @serializable position = new Vec3();
    @serializable rotation = new Quat();
    @serializable scale = new Vec3();
    @serializable size = new Size();
    @serializable anchor = new Vec2();

    constructor (node?: Node) {
        if (!node) return;
        node.getPosition(this.position);
        node.getRotation(this.rotation);
        node.getScale(this.scale);
        const rect = node._getUITransformComp()!;
        this.size.set(rect.contentSize);
        this.anchor.set(rect.anchorPoint);
    }

    apply (node: Node): void {
        node.setRTS(this.rotation, this.position, this.scale);
        const rect = node._getUITransformComp()!;
        rect.setAnchorPoint(this.anchor);
        rect.setContentSize(this.size);
    }
}

/** @engineInternal World-space support, omitted from screen-only builds. */
@ccclass('cc.internal.CanvasSpaceRoot')
export abstract class CanvasRoot extends RenderRoot2D {
    @serializable
    private _space = CanvasSpace.SCREEN;
    // Prefab overrides cannot persist arrays of instance component references.
    @serializable
    private _suspendedRoles = Suspended.NONE;
    // Undo can restore the prefab's serialized flags before it restores the
    // child Camera. Keep the actual component until the transition is reversed.
    private declare _editorSuspendedCamera?: Camera;

    // Store only the inactive space. The active layout is already on the node.
    @type(CanvasLayout)
    protected _alternateLayout: CanvasLayout | null = null;

    // A 2D-only scene may have just the Canvas prefab camera. Preserve its
    // visibility when it temporarily serves as the world viewer.
    @type(Camera)
    private _worldViewer: Camera | null = null;
    @serializable
    private _screenVisibility = 0;
    private _disabling = false;

    /**
     * @en A world-space Canvas cannot be an ancestor or descendant of another Canvas.
     * @zh 世界空间 Canvas 不支持与其他 Canvas 嵌套。
     */
    @type(CanvasSpace)
    get space (): CanvasSpace { return this._space; }
    set space (value: CanvasSpace) {
        if (this._space === value) return;
        const loaded = !!(this._objFlags & CCObjectFlags.IsPreloadStarted);
        const active = !this._disabling && !!(this._objFlags & CCObjectFlags.IsOnEnableCalled);
        if (active) this.onDisable();
        if (this._space === value) {
            if (active && this._canReenable()) this.onEnable();
            return;
        }
        const previous = this._alternateLayout;
        if (this.node?._getUITransformComp()) this._alternateLayout = new CanvasLayout(this.node);
        this._space = value;
        if (value === CanvasSpace.SCREEN) {
            setWorldRoot(this.node, false);
            if (previous) {
                previous.apply(this.node);
            } else if (this.alignCanvasWithScreen && this.node?._getUITransformComp()) {
                const rect = this.node._getUITransformComp()!;
                const size = view.getDesignResolutionSize();
                rect.setContentSize(size);
                this.node.setRTS(Quat.IDENTITY, new Vec3(size.width * rect.anchorX, size.height * rect.anchorY, 0), Vec3.ONE);
            }
            this._restoreScreenComponents();
            if (!previous && !this.alignCanvasWithScreen) this.node.setWorldRotation(Quat.IDENTITY);
            if (this.node?.scene) this._ensureScreenCamera();
        }
        if (loaded) this.__preload();
        if (value === CanvasSpace.WORLD) {
            if (previous) previous.apply(this.node);
            else if (this._suspendedRoles & Suspended.WIDGET) this._placeInScene();
        }
        if (EDITOR_NOT_IN_PREVIEW && this._alternateLayout) {
            recordPrefabLayout(this.node, this._alternateLayout);
        }
        if (active && this._canReenable()) this.onEnable();
    }

    private _canReenable (): boolean {
        return this.enabledInHierarchy && this.isValid
            && !(this._objFlags & CCObjectFlags.ToDestroy)
            && !(this.node._objFlags & CCObjectFlags.ToDestroy);
    }

    /**
     * @en Request an RT redraw on the next visible frame after an external content change.
     * Normal UI changes are tracked automatically. Has no effect on SCREEN or Direct.
     * @zh 外部内容变化后，请求 RT 面板在下一可见帧重绘。普通 UI 变化自动标脏。对 SCREEN 和 Direct 无效。
     */
    public markWorldDirty (): void {
        markWorldSurfaceDirty(this.node);
    }

    /**
     * @en Convert a touch or mouse position to the anchor-relative coordinates of a node in this Canvas.
     * Available with the world-ui feature in both SCREEN and WORLD. This does not test bounds or masks.
     * Returns false and leaves out unchanged if the node belongs to another root or projection fails.
     * @zh 将触摸或鼠标位置转换为本 Canvas 内节点相对锚点的局部坐标。启用世界空间 UI 后两种空间均可用。
     * 不检查边界和遮罩。节点不属于当前根或转换失败时返回 false，保持 out 不变。
     */
    public getLocalPosition (event: EventTouch | EventMouse, node: Node, out: Vec2): boolean {
        if ((!this.enabledInHierarchy && !this._disabling) || !node.isValid || !node.isChildOf(this.node)) return false;
        const surface = this._space === CanvasSpace.WORLD ? worldSurfaceOfRoot(this.node) : undefined;
        if (this._space === CanvasSpace.WORLD && !surface) return false;
        return pointerLocalPosition(event, node, surface, out);
    }

    public abstract get cameraComponent (): Camera | null;
    public abstract set cameraComponent (value: Camera | null);
    public abstract get alignCanvasWithScreen (): boolean;

    private _ensureScreenCamera (): void {
        if (this.cameraComponent) return;
        const node = this.node;
        const viewers = node.scene.getComponentsInChildren(Camera);
        if (viewers.some((cam) => cam.enabled && cam.node.activeInHierarchy && !cam.targetTexture
            && cam.projection === Camera.ProjectionType.ORTHO && (cam.visibility & node.layer))) return;
        // A Canvas authored in world space need not have a UI camera. Create the
        // same kind of owned orthographic camera as a screen Canvas on conversion.
        const rect = node._getUITransformComp()!;
        const eye = new Node('Canvas Camera');
        eye.active = false;
        eye.parent = node;
        const camera = eye.addComponent(Camera)!;
        camera.projection = Camera.ProjectionType.ORTHO;
        camera.clearFlags = Camera.ClearFlag.DEPTH_ONLY;
        camera.visibility = node.layer;
        camera.priority = 1 << 30;
        camera.near = 0.01;
        camera.far = 2000;
        const size = view.getDesignResolutionSize();
        const aspect = size.width / size.height || 1;
        camera.orthoHeight = Math.max(
            0.01,
            Math.abs(rect.height * node.worldScale.y) / 2,
            Math.abs(rect.width * node.worldScale.x) / (2 * aspect),
        );
        eye.setPosition((0.5 - rect.anchorX) * rect.width, (0.5 - rect.anchorY) * rect.height, 10 / (node.worldScale.z || 1));
        this.cameraComponent = camera;
        eye.active = true;
    }

    // A gizmo, offscreen or differently masked camera cannot replace the Canvas viewer.
    private _findWorldViewer (): Camera | undefined {
        const layer = surfaceLayer(this.node);
        return this.node.scene?.getComponentsInChildren(Camera).find((cam) => cam !== this.cameraComponent
            && cam.enabled && cam.node.activeInHierarchy && !cam.inEditorMode && !cam.targetTexture
            && (cam.visibility & layer) !== 0);
    }

    private _placeInScene (): void {
        const node = this.node;
        const camera = this._findWorldViewer();
        if (!camera) return;
        const distance = Math.min(Math.max(10, camera.near * 2), (camera.near + camera.far) / 2);
        const halfHeight = camera.projection === Camera.ProjectionType.ORTHO ? camera.orthoHeight
            : distance * Math.tan(camera.fov * Math.PI / 360);
        const height = node._getUITransformComp()!.height;
        if (height <= 0) return;
        const scale = halfHeight / height;
        node.setWorldPosition(Vec3.scaleAndAdd(new Vec3(), camera.node.worldPosition, camera.node.forward, distance));
        node.setWorldRotation(camera.node.worldRotation);
        node.setWorldScale(scale, scale, scale);
    }

    public abstract __preload (): void;

    protected _prepareWorldSpace (): void {
        setWorldRoot(this.node, true);
        const widget = this.getComponent('cc.Widget') as Widget | null;
        const camera = this.cameraComponent;
        // Leave an external camera under the control of its owner.
        const ownedCamera = camera?.node.parent === this.node ? camera : null;
        const onlyViewer = ownedCamera && ownedCamera.enabled && !ownedCamera.targetTexture && !this._findWorldViewer();
        if (onlyViewer && !this._worldViewer) {
            this._worldViewer = ownedCamera;
            this._screenVisibility = ownedCamera.visibility;
            ownedCamera.visibility |= surfaceLayer(this.node);
            this._suspendedRoles &= ~Suspended.CAMERA;
            ownedCamera.enabled = true;
        }
        if (widget?.enabled) {
            this._suspendedRoles |= Suspended.WIDGET;
            widget.enabled = false;
        }
        if (!onlyViewer && ownedCamera?.enabled) {
            this._suspendedRoles |= Suspended.CAMERA;
            if (EDITOR_NOT_IN_PREVIEW) this._editorSuspendedCamera = ownedCamera;
            ownedCamera.enabled = false;
        }
        const flags = cclegacy.Object.Flags;
        this._objFlags &= ~(flags.IsPositionLocked | flags.IsSizeLocked | flags.IsAnchorLocked);
    }

    private _restoreScreenComponents (): void {
        if (this._worldViewer) {
            if (this._worldViewer.isValid) this._worldViewer.visibility = this._screenVisibility;
            this._worldViewer = null;
        }
        const suspended = this._suspendedRoles;
        this._suspendedRoles = Suspended.NONE;
        if (suspended & Suspended.WIDGET) {
            const widget = this.getComponent('cc.Widget');
            if (widget?.isValid) widget.enabled = true;
        }
        if ((suspended & Suspended.CAMERA) || (EDITOR_NOT_IN_PREVIEW && this._editorSuspendedCamera)) {
            const camera = this.cameraComponent;
            if (camera?.isValid && camera.node.parent === this.node
                && (!EDITOR_NOT_IN_PREVIEW || !this._editorSuspendedCamera || this._editorSuspendedCamera === camera)) {
                camera.enabled = true;
            }
            if (EDITOR_NOT_IN_PREVIEW) this._editorSuspendedCamera = undefined;
        }
    }

    public onEnable (): void {
        if (this._space === CanvasSpace.WORLD) {
            setWorldRoot(this.node, true);
            attachSurface(this);
        }
        super.onEnable();
    }

    public onDisable (): void {
        if (this._disabling) return;
        this._disabling = true;
        try {
            super.onDisable();
            if (this._space === CanvasSpace.WORLD) detachSurface(this);
        } finally {
            this._disabling = false;
        }
    }

    // Undo restores serialized fields directly. Reconcile transient state without
    // swapping the two layouts or registering the same screen a second time.
    public onRestore (): void {
        if (!this.node?.scene || !(this._objFlags & CCObjectFlags.IsPreloadStarted)) return;
        if (this._space === CanvasSpace.WORLD) {
            this._prepareWorldSpace();
            if (this.enabledInHierarchy) {
                attachSurface(this);
                this.markWorldDirty();
            }
        } else {
            detachSurface(this);
            setWorldRoot(this.node, false);
            this._restoreScreenComponents();
            this.__preload();
        }
    }

    public onDestroy (): void {
        super.onDestroy();
        detachSurface(this);
        setWorldRoot(this.node, false);
        if (this.node && !(this.node._objFlags & CCObjectFlags.Destroying)) {
            this._restoreScreenComponents();
        }
    }
}
