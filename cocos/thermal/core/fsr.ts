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
import type { IThermalFsr } from './types';

/** 从未解析成功时的重试间隔（毫秒） */
const RESOLVE_RETRY_MS = 1000;

interface FsrSnapshot {
    enabled: boolean;
    material: Material | null;
    sharpness: number;
}

/**
 * @en Drives the custom pipeline's FSR pass from the thermal shading scale.
 *
 * The default custom pipeline builder ('Builtin') owns an independent FSR pass
 * (`BuiltinFsrPassBuilder`: cc-fsr-easu + cc-fsr-rcas, effect pipeline/post-process/fsr1).
 * It is NOT part of the deprecated custom-pipeline-post-process framework: no `cc.PostProcess`,
 * no `SettingPass`, no `passContext`. It only needs the camera's `BuiltinPipelineSettings.fsr`.
 *
 * This class therefore only does three things:
 *   1) make sure the camera has `BuiltinPipelineSettings` (attach it at runtime if missing);
 *   2) write { enabled, material, sharpness } into `settings.fsr` while scale < 1;
 *   3) restore the original settings when scale goes back (or when FSR is disabled).
 *
 * @zh 用温控的 shadingScale 驱动自定义管线的 FSR pass。
 *
 * 默认自定义管线 builder（'Builtin'）自带一个独立 FSR pass（`BuiltinFsrPassBuilder`：
 * cc-fsr-easu + cc-fsr-rcas，effect 为 pipeline/post-process/fsr1），它不属于已废弃的
 * custom-pipeline-post-process 框架（不用 cc.PostProcess / SettingPass / passContext），
 * 只依赖相机的 `BuiltinPipelineSettings.fsr`。
 *
 * 所以本类只做三件事：
 *   1) 确保相机上有 `BuiltinPipelineSettings`（没有就运行时挂一个）；
 *   2) scale < 1 期间把 { enabled, material, sharpness } 写进 `settings.fsr`；
 *   3) scale 回到 1（或 FSR 被关掉）时还原相机原来的设置。
 *
 * SCOPE: FSR upscales the 3D render target that shadingScale shrinks. It cannot compensate a
 * Canvas/UI camera, because the UI pass is rendered after the 3D upscale at native resolution.
 * For 2D/UI-heavy games disable FSR (enableFsr=false) and rely on the frame-rate lever.
 *
 * SCOPE：FSR 只升采样 shadingScale 缩小的那张 3D RT；UI 在升采样之后按原生分辨率绘制，补不了。
 * 2D/UI 为主的游戏应关掉 FSR（enableFsr=false），只用帧率杠杆。
 */
export class ThermalFsr implements IThermalFsr {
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
                    // 相机已销毁/换场景：不要拿旧快照去写旧相机，直接丢弃缓存，
                    // 避免每帧重复写已失效的 settings。
                    this._dropCache();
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
        if (this._settings && this._snapshot && this._isCacheValid()) {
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
        if (!this._settings || !this._camera) {
            return false;
        }
        const node = this._camera.node;
        if (!node) {
            return false;
        }
        // 测试替身没有 isValid（undefined）：当作有效，只在明确失效时重建。
        if (node.isValid === false) {
            return false;
        }
        const scene = director.getScene();
        if (scene && node.scene && node.scene !== scene) {
            return false;
        }
        return true;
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
        let best: any = null;
        let bestScore = 0;
        for (let i = 0; i < cams.length; i++) {
            const cam = cams[i];
            if (!cam) {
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
        if (cams.length > 0) {
            return cams[0];
        }
        return typeof scene.getComponentInChildren === 'function' ? scene.getComponentInChildren(Camera) : null;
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
            // 换场景后旧相机已销毁（或已不是当前场景）——旧快照不能拿去还原新相机，直接丢弃重解析。
            // 这种情况不节流：用户已经看到降档画面，必须尽快把 FSR 补到新相机上。
            this._dropCache();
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
