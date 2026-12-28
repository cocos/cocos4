/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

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

import { director } from '../../../game/director';
import { cclegacy } from '../../../core';
import type { IThermalAction } from '../types';
import { buildLevels } from './levels';

const LEVEL_EPSILON = 1e-6;

/**
 * Reads the runtime shading scale. In the current WeChat mini game setup (custom pipeline), this is
 * director.root.pipeline (a WebPipeline), whose shadingScale reads pipelineSceneData.shadingScale.
 * The default 1.0 means "not overridden" (matching the builtin pipeline's runtime-override sentinel).
 */
function defaultReadScale (): number {
    const pipeline = director.root?.pipeline;
    return pipeline ? pipeline.shadingScale : 1.0;
}

/**
 * Writes the runtime shading scale and forces RT rebuild. The WebPipeline shadingScale setter only
 * writes pipelineSceneData and does not rebuild render targets, so forceResizeAllWindows is required,
 * otherwise "the value changes but the RT size does not".
 *
 * Known limitation: when the editor has configured a per-camera shadingScale < 1,
 * readScale() still returns 1.0 (the pipelineSceneData default), so the tiers start from 1.0. This
 * thermal control does not support that scenario yet.
 */
function defaultWriteScale (scale: number): void {
    const pipeline = director.root?.pipeline;
    if (pipeline) {
        pipeline.shadingScale = scale;
    }
    // 双可选链：rendering 或方法本身缺失时都不抛
    cclegacy.rendering?.forceResizeAllWindows?.();
}

/**
 * @en Resolution action of the thermal control: steps the shading scale down/up through discrete
 * tiers, never jumping straight to the floor. The original scale is recorded at construction time
 * and restored by restore(). The FSR pass is driven by the controller, which polls shadingScale at
 * frame end — not by this class; the FSR material comes from `thermal.setFsrMaterial()`.
 * @zh 温控的分辨率动作：按离散档位逐档降/升渲染缩放（shadingScale），绝不一步到地板。构造时记录
 * 原值，restore() 还原。FSR pass 由控制器在帧末轮询 shadingScale 驱动（不在本类里）；FSR 材质通过
 * `thermal.setFsrMaterial()` 提供。
 *
 * SCOPE: the runtime shadingScale resizes 3D camera render targets only. A Canvas/UI camera is
 * NOT scaled, so a full-screen 2D Sprite/UI shader keeps its native fragment count. For 2D/UI
 * heavy games disable this action (enableScale=false) and use the frame-rate lever only.
 */
export class ScaleAction implements IThermalAction {
    private _originalScale: number;
    private _currentScale: number;
    private _minScale: number;
    private _levels: number[];
    /** 档位梯度（不含原始值与地板），setTiers 会替换它 */
    private _tiers: number[];
    private _writeScale: (scale: number) => void;
    private _readScale: () => number;
    private _enabled = true;
    /** 多相机 DRS 守卫：false 时拒绝把分辨率降到 1.0 以下（见 multi-camera-drs-guard） */
    private _canScaleDown: (() => boolean) | null = null;

    /**
     * @param minScale - The floor scale. Default 0.6.
     * @param tiers - Discrete descending tiers used to step down. Default [0.85, 0.7].
     * @param readScale - Injectable reader (used by tests). Defaults to reading the runtime pipeline shadingScale.
     * @param writeScale - Injectable writer (used by tests). Defaults to writing pipeline shadingScale + forceResize.
     */
    constructor (
        minScale = 0.6,
        tiers: number[] = [0.85, 0.7],
        readScale: () => number = defaultReadScale,
        writeScale: (scale: number) => void = defaultWriteScale,
    ) {
        this._minScale = minScale;
        this._writeScale = writeScale;
        this._readScale = readScale;
        this._originalScale = readScale();
        this._currentScale = this._originalScale;
        this._tiers = (tiers || []).slice();
        this._levels = buildLevels(this._originalScale, this._tiers, minScale);
    }

    /**
     * @en Replaces this lever's tier table at runtime (the two-axis config and runtime tuning both go
     * through it). The ladder is rebuilt from the original scale; the lever is restored to the top
     * tier and the step counter resets, because "tier 1 of the old ladder" has no meaning on a new ladder.
     * @zh 运行时替换该杠杆的档位梯度（两轴配置与运行时调参共用）。按原始缩放重建档位表，并把杠杆还原到最高档、
     * 步数归零 —— 旧梯度的"第 1 档"在新梯度上没有意义。
     * @param tiers - descending tiers between the original scale and the floor
     * @param minScale - optional new floor
     */
    public setTiers (tiers: number[], minScale?: number, keepCurrent = false): void {
        if (Number.isFinite(minScale as number)) {
            this._minScale = minScale as number;
        }
        this._tiers = (tiers || []).filter((v) => Number.isFinite(v));
        this._levels = buildLevels(this._originalScale, this._tiers, this._minScale);
        if (keepCurrent) {
            // 只是按阶梯重建表：当前值还在新表里就别动，否则把内部值对齐到最高档。
            // 不写引擎 —— 这张表可能是在 enable() 之前同步的，不能提前改项目画质。
            const current = this._currentScale;
            if (!this._levels.some((value) => Math.abs(value - current) <= LEVEL_EPSILON)) {
                this._currentScale = this._levels.length > 0 ? this._levels[0] : this._originalScale;
            }
        } else {
            // 还原到最高档：旧档位在新梯度上不存在，留着会让档位判断失真
            this._currentScale = this._levels[0];
            this._writeScale(this._currentScale);
        }
    }

    /** 当前档位梯度（不含原始缩放与地板），供状态展示 */
    public getTiers (): number[] {
        return this._tiers.slice();
    }

    /** 实际可执行的档位（含原始缩放与地板），供控制器做"声明值是否可达"的体检。 */
    public getLevels (): number[] {
        return this._levels.slice();
    }

    /**
     * 外部可能直接改 pipeline.shadingScale（手动 setScale、DRS 循环、screen.resolutionScale…），
     * 缓存会漂移。每次决策前用注入的 reader 读一次实时值，保证"降档"不会变成"升分辨率"。
     */
    private _syncCurrent (): void {
        const live = this._readScale();
        if (typeof live === 'number' && Number.isFinite(live)) {
            this._currentScale = live;
        }
    }

    /** 档位表降序：返回第一个严格小于 v 的档（= 下一档）。
     *  必须从 i=0 扫起：外部写入超采样（如 setScale(2.0)）时，表内 top 档 1.0 才是"下一档"，
     *  从 i=1 起会一步跳过它（2.0 → 0.85）。 */
    private _nextBelow (v: number): number | null {
        for (let i = 0; i < this._levels.length; i++) {
            if (this._levels[i] < v - LEVEL_EPSILON) return this._levels[i];
        }
        return null;
    }

    /** 返回严格大于 v 的最小档（= 上一档） */
    private _nextAbove (v: number): number | null {
        for (let i = this._levels.length - 1; i >= 0; i--) {
            if (this._levels[i] > v + LEVEL_EPSILON) return this._levels[i];
        }
        return null;
    }

    /**
     * @en Installs (or clears) the read-only multi-camera DRS guard used by `stepDown()`. A setter
     * rather than a constructor parameter, so the public construction signature stays stable.
     * @zh 安装/清除 `stepDown()` 使用的只读多相机 DRS 守卫。用 setter 而不是构造参数，保持公开的
     * 构造签名不变。
     */
    public setDownscaleGuard (canScaleDown: (() => boolean) | null): void {
        this._canScaleDown = canScaleDown;
    }

    /**
     * @en Steps the shading scale down by one tier. Returns false once the floor is reached, and also
     * when the read-only multi-camera DRS guard currently forbids going below 1.0 (the check happens
     * *before* the write, so the global scale is never lowered in a multi-camera window).
     * @zh 渲染缩放降一档。到达地板后返回 false；只读的多相机 DRS 守卫当前禁止降到 1.0 以下时也返回
     * false（判定发生在**写入之前**，所以多相机窗口里全局 scale 永远不会被压低）。
     */
    public stepDown (): boolean {
        if (!this._enabled) {
            return false;
        }
        if (this._canScaleDown && !this._canScaleDown()) {
            return false;
        }
        this._syncCurrent();
        const next = this._nextBelow(this._currentScale);
        if (next === null) {
            return false;
        }
        this._currentScale = next;
        this._writeScale(next);
        return true;
    }

    /**
     * @en Steps the shading scale up by one tier. Returns false once the original scale is restored.
     * @zh 渲染缩放升一档。恢复到原值后返回 false。
     */
    public stepUp (): boolean {
        if (!this._enabled) {
            return false;
        }
        this._syncCurrent();
        const next = this._nextAbove(this._currentScale);
        if (next === null) {
            return false;
        }
        this._currentScale = next;
        this._writeScale(next);
        return true;
    }

    /**
     * @en Returns the current shading scale tier.
     * @zh 返回当前分辨率档位。
     */
    public getCurrent (): number {
        this._syncCurrent();
        return this._currentScale;
    }

    /**
     * @en Enables/disables the scale lever. Disabling restores the original scale and FSR state.
     * @zh 启用/禁用 scale 杠杆。禁用时还原原缩放和 FSR 状态。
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

    public isEnabled (): boolean {
        return this._enabled;
    }

    /**
     * @en Forces the scale to `scale` without going through the tier ladder. Reserved for the DRS
     * guard, which has to put the global scale back to 1.0 on the same frame a second full-pipeline
     * camera appears (otherwise the pipeline would render a scaled frame that clears the window).
     * The original-scale snapshot is left untouched, so `restore()` still returns to the project's
     * configured value.
     * @zh 绕过档位阶梯直接把缩放写成 `scale`。只供 DRS 守卫使用：第二台完整管线相机出现的**同一帧**
     * 必须把全局缩放抬回 1.0（否则管线会用缩放后的尺寸渲染，触发清屏）。原值快照不动，`restore()`
     * 仍回到项目配置的值。
     */
    public forceScale (scale: number): void {
        if (!Number.isFinite(scale) || scale <= 0) {
            return;
        }
        this._currentScale = scale;
        this._writeScale(scale);
    }

    /**
     * @en Restores the shading scale recorded at construction time.
     * @zh 还原到构造时记录的原缩放值。
     */
    public restore (): void {
        this._currentScale = this._originalScale;
        this._writeScale(this._originalScale);
    }
}
