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

import type { FrameTimeSource, IThermalStrategy, ThermalConfig, ThermalStrategyAction } from '../core/types';

function defaultTimeSource (): number {
    return performance.now();
}

/**
 * @en Default strategy: frame-time budget + cool-down.
 *
 * Decision rule for each update(avgMs, targetMs):
 * - diff = (avgMs - targetMs) / targetMs * 100%.
 * - DOWN: diff >= triggerPercent (immediate).
 * - NONE: otherwise, or during cool-down.
 *
 * Upgrade is not driven by frame time: a frame cap pulls the measured frame time up to the budget,
 * which makes a frame-time-only "headroom" signal unreliable. Upgrades use the explicit probe path
 * in the auto controller instead.
 * @zh 默认策略：帧时间预算 + 冷却。
 * 每次 update(avgMs, targetMs)：diff = (avgMs - targetMs) / targetMs * 100%；
 * diff >= triggerPercent 立即 DOWN，其余情况或冷却期内返回 NONE。
 * 升档不由帧时间驱动：限帧会把实测帧时间拉到预算附近，"有富余"的帧时间信号不可靠；
 * 升档走 auto 控制器里的显式试探路径。
 */
export class ThermalStrategy implements IThermalStrategy {
    private _triggerPercent: number;
    private _cooldownMs: number;
    private _timeSource: FrameTimeSource;

    /** -1 means "not in cool-down". */
    private _cooldownUntil = -1;

    /**
     * @param config - Optional tuning; unset fields fall back to the defaults in ThermalConfig.
     * @param timeSource - Injectable timestamp source (used by tests). Defaults to performance.now.
     */
    constructor (config: ThermalConfig = {}, timeSource: FrameTimeSource = defaultTimeSource) {
        this._triggerPercent = config.triggerPercent ?? 10;
        this._cooldownMs = (config.cooldownSeconds ?? 10) * 1000;
        this._timeSource = timeSource;
    }

    /**
     * @en Decides one step based on the averaged frame time and the current frame time budget.
     * @param avgMs - Averaged actual frame time, in milliseconds.
     * @param targetMs - Current frame time budget, in milliseconds (1000 / current frame rate). Never cached.
     * @returns 'DOWN' or 'NONE'.
     * @zh 基于平均帧时间与当前帧时间预算做一次决策。
     * @param avgMs - 平均实际帧时间（毫秒）。
     * @param targetMs - 当前帧时间预算（毫秒，1000 / 当前帧率）。从不缓存。
     * @returns 'DOWN' 或 'NONE'。
     */
    public update (avgMs: number, targetMs: number): ThermalStrategyAction {
        if (targetMs <= 0) {
            return 'NONE';
        }
        const now = this._timeSource();
        if (now < this._cooldownUntil) {
            return 'NONE';
        }
        const diffPercent = ((avgMs - targetMs) / targetMs) * 100;
        if (diffPercent >= this._triggerPercent) {
            this._cooldownUntil = now + this._cooldownMs;
            return 'DOWN';
        }
        return 'NONE';
    }

    /**
     * @en Sets the down-grade trigger threshold (percent). Takes effect immediately.
     * @zh 设置降档触发阈值（百分比），立即生效。
     */
    public setThreshold (percent: number): void {
        this._triggerPercent = percent;
    }

    /**
     * @en Sets the cool-down duration (seconds) after each DOWN decision.
     * @zh 设置每次 DOWN 决策后的冷却时长（秒）。
     */
    public setCooldownSeconds (seconds: number): void {
        this._cooldownMs = seconds * 1000;
    }

    /**
     * @en Clears the transient cool-down state.
     * @zh 清空瞬态冷却状态。
     */
    public reset (): void {
        this._cooldownUntil = -1;
    }
}
