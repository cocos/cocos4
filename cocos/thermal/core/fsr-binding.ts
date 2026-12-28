/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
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

import { warn as debugWarn } from '../../core/platform/debug';
import { director } from '../../game/director';
import { Camera } from '../../misc/camera-component';
import { Layers } from '../../scene-graph/layers';
import type { Material } from '../../asset/assets/material';
import type { IFsrBinding } from './types';

/** 从未解析成功时的重试间隔（毫秒） */
const RESOLVE_RETRY_MS = 1000;

interface FsrSnapshot {
    enabled: boolean;
    material: Material | null;
    sharpness: number;
}

/**
 * @en Binds the thermal resolution change to the Builtin pipeline's FSR configuration.
 *
 * This class does NOT implement FSR. The FSR implementation lives in the Builtin pipeline
 * (`BuiltinFsrPassBuilder` in `editor/assets/default_renderpipeline/builtin-pipeline.ts`): it owns the
 * two passes (`cc-fsr-easu` + `cc-fsr-rcas`) and already decides by itself whether to emit them
 * (`enableShadingScale && shadingScale < 1.0`). This class only does three things:
 *   1) resolve the 3D camera and make sure it has `BuiltinPipelineSettings`;
 *   2) while `shadingScale < 1`, write the thermal FSR settings (material / sharpness / enabled)
 *      into that camera's `settings.fsr`;
 *   3) restore the user's original settings when the scale goes back, so nothing is left behind.
 * There is no second FSR implementation and no second FSR switch: `settings.fsr` is the single owner
 * of that state, and thermal is only its temporary override.
 *
 * @zh 把温控的分辨率变化绑定到 Builtin 管线的 FSR 配置上。
 *
 * 本类不实现 FSR。FSR 的实现在 Builtin 管线（`editor/assets/default_renderpipeline/builtin-pipeline.ts`
 * 的 `BuiltinFsrPassBuilder`）：它拥有两趟 pass（`cc-fsr-easu` + `cc-fsr-rcas`），并且已经自己按
 * `enableShadingScale && shadingScale < 1.0` 决定是否出 pass。本类只做三件事：
 *   1) 找到 3D 相机，确保它有 `BuiltinPipelineSettings`；
 *   2) 在 `shadingScale < 1` 期间，把温控的 FSR 配置（材质 / 锐度 / 开关）写进该相机的 `settings.fsr`；
 *   3) 缩放回 1 时还原用户原来的配置，保证温控退场后不残留。
 * 没有第二份 FSR 实现，也没有第二个 FSR 开关：`settings.fsr` 是这份状态的唯一所有者，
 * 温控只是它的临时覆盖者。
 */
export class DynamicResolutionFsrBinding implements IFsrBinding {
    private _material: Material | null;
    private _sharpness: number;
    private _settings: any = null;
    private _snapshot: FsrSnapshot | null = null;
    /** 缓存的目标相机。换场景/销毁后必须重新解析，否则会一直写旧相机的 settings。 */
    private _camera: any = null;
    private _warnedMaterial = false;
    private _warnedComponent = false;
    private _lastScale = 1;
    /** 下一次允许尝试解析相机的时刻（performance.now 口径）；0 = 不节流 */
    private _nextResolveAt = 0;
    private _enabled = true;

    constructor (material: Material | null = null, sharpness = 0.8) {
        this._material = material;
        this._sharpness = sharpness;
    }

    public setMaterial (material: Material | null): void {
        this._material = material;
        if (this._lastScale < 1) {
            this.apply(this._lastScale);
        }
    }

    public isEnabled (): boolean {
        return this._enabled;
    }

    /**
     * @en Whether the cached camera/settings are stale (never resolved, scene switched, camera
     * destroyed). The controller uses it to re-apply FSR even when `shadingScale` did not change,
     * so a new scene/camera still gets the FSR pass.
     * @zh 缓存的相机/设置是否已失效（尚未解析、换场景、相机销毁）。控制器据此在
     * `shadingScale` 没有变化时也重新 apply 一次，保证新场景/新相机仍能拿到 FSR。
     */
    public needsResolve (): boolean {
        return !this._isCacheValid();
    }

    public apply (scale: number): void {
        this._lastScale = scale;
        if (!this._enabled) {
            return;
        }
        // scale 没降（>= 1）：还原相机原来的 FSR 设置。
        if (scale >= 1) {
            if (this._settings) {
                if (this._isCacheValid()) {
                    this._restore(this._settings);
                } else {
                    // 相机被禁用但还活着：先把快照写回去，再丢弃缓存；
                    // 已销毁/换场景则只丢弃，不拿旧快照去写旧相机。
                    this._dropCacheRestoringIfAlive();
                }
            }
            return;
        }
        const settings = this._ensureSettings();
        if (!settings) {
            return;
        }
        if (!this._snapshot) {
            this._snapshot = {
                enabled: settings.fsr.enabled,
                material: settings.fsr.material,
                sharpness: settings.fsr.sharpness,
            };
        }
        const material = this._material ?? settings.fsr.material;
        if (!material) {
            if (!this._warnedMaterial) {
                this._warnedMaterial = true;
                debugWarn('[Thermal] FSR material is not set; shadingScale falls back to plain downsampling. '
                        + 'Load the FSR material and pass it to thermal.setFsrMaterial().');
            }
            return;
        }
        settings.fsr.enabled = true;
        settings.fsr.material = material;
        settings.fsr.sharpness = this._sharpness;
    }

    /**
     * @en Enables/disables FSR. Disabling restores the camera's original FSR settings.
     * @zh 启用/禁用 FSR。禁用时还原相机原来的 FSR 设置。
     */
    public setEnabled (enabled: boolean): void {
        if (this._enabled === enabled) {
            return;
        }
        this._enabled = enabled;
        if (!enabled) {
            this.restore();
        }
    }

    public restore (): void {
        if (this._settings && this._snapshot && this._isCameraAliveInScene()) {
            this._restore(this._settings);
        }
        this._settings = null;
        this._snapshot = null;
        this._camera = null;
        this._lastScale = 1;
        this._nextResolveAt = 0;
    }

    /**
     * @en Whether the cached camera/settings still belong to the current scene. A destroyed camera
     * (scene switch) or a different active scene invalidates the cache; the next apply() re-resolves.
     * @zh 缓存的目标相机是否仍属于当前场景。相机被销毁（换场景）或活动场景不同都算失效，
     * 下一次 apply() 会重新解析，避免把 FSR 写到旧场景的相机上。
     */
    private _isCacheValid (): boolean {
        if (!this._isCameraAliveInScene()) {
            return false;
        }
        // 运行时 camera.enabled = false 不改变 node.isValid，必须单独看：
        // 被禁用的相机不能再作为 FSR 的目标，否则会把后处理写到一个不渲染的相机上。
        return this._camera.enabledInHierarchy !== false;
    }

    /** 相机是否还活着且仍在当前场景（不看 enabled：禁用的相机不渲染，但写回是安全的）。 */
    private _isCameraAliveInScene (): boolean {
        const cam = this._camera;
        const node = cam?.node;
        if (!cam || !node || node.isValid === false) {
            return false;
        }
        const scene = director.getScene();
        return !scene || !node.scene || node.scene === scene;
    }

    /** 丢弃缓存前，若相机还活着就先把快照写回去，避免"温控值被当成用户原值"。 */
    private _dropCacheRestoringIfAlive (): void {
        if (this._settings && this._snapshot && this._isCameraAliveInScene()) {
            this._restore(this._settings);
        }
        this._dropCache();
    }

    /** 丢弃缓存（旧相机已不在当前场景）：不还原旧快照，避免把旧场景的 FSR 设置写到新相机上 */
    private _dropCache (): void {
        this._settings = null;
        this._snapshot = null;
        this._camera = null;
        this._nextResolveAt = 0;
    }

    private _restore (settings: any): void {
        if (!this._snapshot) {
            return;
        }
        settings.fsr.enabled = this._snapshot.enabled;
        settings.fsr.material = this._snapshot.material;
        settings.fsr.sharpness = this._snapshot.sharpness;
    }

    /**
     * 挑 FSR 的目标相机。判据必须和管线"到底会缩哪台相机"一致 —— 管线的判据是
     * visibility & Layers.Enum.DEFAULT（完整管线相机），不是投影类型。
     *
     * 排序：完整管线相机（+2）> 透视相机（+1），同分取场景顺序里第一个；一台都打分为 0 时退回 cams[0]。
     * 场景没有 `getComponentsInChildren` 时（测试替身）退回 `getComponentInChildren`。
     */
    private _pickCamera (scene: any): any {
        let cams: any[] = [];
        if (typeof scene.getComponentsInChildren === 'function') {
            cams = scene.getComponentsInChildren(Camera) || [];
        }
        // 测试替身没有 enabledInHierarchy（undefined）：当作启用。
        const usable = (cam: any): boolean => !!cam && cam.enabledInHierarchy !== false;
        let best: any = null;
        let bestScore = 0;
        for (let i = 0; i < cams.length; i++) {
            const cam = cams[i];
            if (!usable(cam)) {
                continue;
            }
            let score = 0;
            if (((cam.visibility | 0) & Layers.Enum.DEFAULT) !== 0) {
                score += 2;
            }
            if (cam.projection === Camera.ProjectionType.PERSPECTIVE) {
                score += 1;
            }
            if (score > bestScore) {
                bestScore = score;
                best = cam;
            }
        }
        if (best) {
            return best;
        }
        // 兜底也只从启用的相机里挑；全都禁用时返回 null，绝不退回禁用相机。
        if (cams.length > 0) {
            for (let i = 0; i < cams.length; i++) {
                if (usable(cams[i])) {
                    return cams[i];
                }
            }
            return null;
        }
        const fallback = typeof scene.getComponentInChildren === 'function'
            ? scene.getComponentInChildren(Camera)
            : null;
        return usable(fallback) ? fallback : null;
    }

    /**
     * 拿到相机上的 PipelineSettings（`BuiltinPipelineSettings` 组件上的那一份）。
     * 失败时返回 null，并且不置粘性降级：从未解析成功时按 RESOLVE_RETRY_MS 定期重试
     * （UI→3D 过渡期可能暂时没有相机，不能每帧遍历场景）；已有缓存但失效（换场景/相机销毁）
     * 时立即丢弃重解析，不节流。
     */
    private _ensureSettings (): any {
        if (this._settings) {
            if (this._isCacheValid()) {
                return this._settings;
            }
            // 相机只是被禁用（node 仍有效、同场景）时，写回是安全的：不还原就丢失用户原值，
            // 等它重新启用并被选中时会把温控写入的值当成"用户原值"快照，restore() 永远清不掉。
            // 只有相机已销毁 / 已换场景时才不能碰旧快照，直接丢弃即可。
            this._dropCacheRestoringIfAlive();
        } else {
            // 从未解析成功：按 RESOLVE_RETRY_MS 节流。UI→3D 过渡期可能暂时没有相机，
            // 控制器在 scale < 1 时每帧都会问一次 needsResolve()，不能每帧都遍历场景。
            const now = performance.now();
            if (now < this._nextResolveAt) {
                return null;
            }
            this._nextResolveAt = now + RESOLVE_RETRY_MS;
        }
        const scene = director.getScene();
        if (!scene) {
            return null;
        }
        const camera = this._pickCamera(scene as any);
        if (!camera) {
            return null;
        }
        const renderCamera: any = camera.camera;
        let comp: any = null;
        try {
            comp = camera.node.getComponent('BuiltinPipelineSettings');
        } catch (e) {
            comp = null;
        }
        if (!comp) {
            try {
                comp = camera.node.addComponent('BuiltinPipelineSettings');
            } catch (e) {
                comp = null;
            }
            if (!comp) {
                if (!this._warnedComponent) {
                    this._warnedComponent = true;
                    debugWarn('[Thermal] BuiltinPipelineSettings is unavailable; FSR falls back to plain downsampling '
                            + 'for now (will retry periodically). Enable the `custom-pipeline-builtin-scripts` feature '
                            + 'if you expect FSR to work.');
                }
                return null;
            }
        }
        let settings: any = comp && typeof comp.getPipelineSettings === 'function'
            ? comp.getPipelineSettings()
            : null;
        if (!settings && renderCamera) {
            settings = renderCamera.pipelineSettings;
        }
        if (!settings) {
            return null;
        }
        if (!settings.fsr) {
            settings.fsr = { enabled: false, material: null, sharpness: 0.8 };
        }
        if (renderCamera) {
            renderCamera.pipelineSettings = settings;
        }
        this._settings = settings;
        this._camera = camera;
        // 解析成功：清掉重试节流，下一次失效时可以立即重解析。
        this._nextResolveAt = 0;
        return settings;
    }
}
