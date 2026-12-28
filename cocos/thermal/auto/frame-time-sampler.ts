/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated engine source code (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 copies of the Software, and to permit persons to whom the Software is
 furnished to do so, subject to the following conditions:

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

import { director, DirectorEvent } from '../../game/director';
import type { IFrameTimeSampler, FrameTimeSource } from '../core/types';

/** 超过这个间隔就不当作一帧（切后台、断点、系统挂起都会造出几十秒的间隔） */
const MAX_FRAME_DELTA_MS = 1000;

interface FrameTimeSample {
    time: number;
    /** 参与均值计算的帧时间（可能被单帧钳制压过） */
    frameTime: number;
    /** 未钳制的原始帧间隔，只用于"有效覆盖时长"（慢机器上钳制会让覆盖度永远不够） */
    coverageTime: number;
}

function defaultFrameTimeSource (): number {
    return performance.now();
}

/**
 * @en Samples raw frame time on the JS side without touching core.
 * It listens to the director's BEFORE_UPDATE event, measures the interval between
 * two adjacent frames, and keeps a sliding window over the most recent windowSeconds.
 * The window is time-based, so its span does not drift with the frame rate.
 * @zh 在 JS 侧自采原始帧时间，不动 core。它监听导演的 BEFORE_UPDATE 事件，测量相邻两帧的间隔，
 * 并保留最近 windowSeconds 秒内的样本。窗口按时间开窗，跨度不随帧率漂移。
 */
export class FrameTimeSampler implements IFrameTimeSampler {
    private _samples: FrameTimeSample[] = [];
    private _windowSeconds: number;
    private _timeSource: FrameTimeSource;
    private _lastTime = 0;
    private _running = false;
    /** 单帧钳制上限（毫秒）；0 表示不启用 */
    private _capMs = 0;

    /**
     * @param windowSeconds - Length of the sliding window in seconds. Default 20.
     * @param timeSource - Injectable timestamp source (used by tests). Defaults to performance.now.
     */
    constructor (windowSeconds = 20, timeSource: FrameTimeSource = defaultFrameTimeSource) {
        this._windowSeconds = windowSeconds;
        this._timeSource = timeSource;
    }

    /**
     * @en Starts sampling. The director listener is registered only when started.
     * NOTE: the sliding window is not cleared here. If sampling was stopped and restarted,
     * samples captured before the stop keep contributing to the average until they fall out of the
     * time window (samples older than windowSeconds are pruned on the next frame). Call reset()
     * first when you need statistics for the new session only.
     * @zh 开始采样。仅在启动后才注册导演监听。
     * 注意：这里不会清空滑动窗口。若中间 stop 过，停止前的样本会继续参与平均，
     * 直到它们超出时间窗（超过 windowSeconds 的样本会在下一帧被裁掉）。
     * 需要只统计新会话时，先调 reset()。
     */
    public start (): void {
        if (this._running) {
            return;
        }
        this._running = true;
        this._lastTime = this._timeSource();
        director.on(DirectorEvent.BEFORE_UPDATE, this._onBeforeUpdate, this);
    }

    /**
     * @en Stops sampling and unregisters the director listener (zero-overhead when stopped).
     * The window is intentionally kept, so the last average stays readable after stopping (logging,
     * reporting). It is NOT a "discard" operation — use reset() for that.
     * @zh 停止采样并注销导演监听（停止后零开销）。
     * 窗口数据刻意保留，停止后仍能读到最后一次平均值（日志/上报用）；它不是"丢弃"操作，
     * 要丢弃请调 reset()。
     */
    public stop (): void {
        if (!this._running) {
            return;
        }
        this._running = false;
        director.off(DirectorEvent.BEFORE_UPDATE, this._onBeforeUpdate, this);
    }

    /**
     * @en Length of the sliding window in seconds. Exposed so the controller can align its
     * resume() warm-up with the window (a 5s warm-up over a 20s window would decide on half-empty data).
     * @zh 滑动窗口长度（秒）。暴露给控制器，让 resume() 的预热能对齐窗口长度
     *（5s 预热配 20s 窗口 = 用半空的数据做决策）。
     */
    public get windowSeconds (): number {
        return this._windowSeconds;
    }

    /**
     * @en Caps the frame time of a single sample, in milliseconds. A raw interval longer than this is
     * recorded at the cap, so one stall (GC, asset upload, devtools throttling) counts as one slow frame
     * instead of being averaged in at its full length — and cannot drag the window average over the
     * trigger threshold on its own. Intervals still longer than MAX_FRAME_DELTA_MS are dropped outright.
     * Pass 0 or a negative value to disable the cap.
     * @zh 单帧帧时间上限（毫秒）。超过上限的原始间隔会按上限记入窗口，于是一次停顿
     *（GC、资源加载、开发者工具节流）只算作"一帧慢"，而不是按原长度参与平均，
     * 因此单帧尖刺无法把窗口均值拖过触发阈值。仍然超过 MAX_FRAME_DELTA_MS 的间隔会被直接丢弃。
     * 传 0 或负数表示不启用。
     */
    public setFrameTimeCapMs (ms: number): void {
        this._capMs = (Number.isFinite(ms) && ms > 0) ? ms : 0;
    }

    /**
     * @en Current single-frame cap in milliseconds (0 = disabled).
     * @zh 当前的单帧钳制上限（毫秒），0 表示未启用。
     */
    public get frameTimeCapMs (): number {
        return this._capMs;
    }

    /**
     * @en Clears the sliding window.
     * @zh 清空滑动窗口。
     */
    public reset (): void {
        this._samples.length = 0;
        this._lastTime = this._timeSource();
    }

    /**
     * @en Number of samples currently in the sliding window.
     * The controller uses it to avoid deciding on a nearly-empty window: after `reset()` (warm-up end,
     * resume, or a manual action) a single slow "frame" can otherwise dominate the average.
     * @zh 当前滑动窗口里的样本数。控制器用它避免"半空窗口"下就下判定：
     * `reset()` 之后（预热结束、resume、手动动作）窗口里可能只有一两个样本，
     * 一个 993ms 的异常间隔就能把均值抬到 +5858%，直接误降档。
     */
    public getSampleCount (): number {
        return this._samples.length;
    }

    /**
     * @en Time span covered by the samples currently in the window, in milliseconds
     * (last sample time - first sample time). Returns 0 for an empty/single-sample window.
     * The controller uses it to require enough *time coverage* before deciding, instead of a
     * fixed sample count that a low frame rate can never reach.
     * @zh 当前窗口内样本覆盖的时间跨度（ms）：最后一个样本时间 - 第一个样本时间。
     * 空窗口/单样本返回 0。控制器用它要求足够的"时间覆盖度"再判定，
     * 而不是用低帧率下永远达不到的固定条数。
     */
    public getWindowSpanMs (): number {
        if (this._samples.length < 2) {
            return 0;
        }
        return this._samples[this._samples.length - 1].time - this._samples[0].time;
    }

    /**
     * @en Effective time really covered by the recorded samples: the sum of their **uncapped** raw
     * frame intervals. A suspended/backgrounded gap is dropped from the window (no sample is
     * recorded for it), so it does not inflate coverage the way `getWindowSpanMs()` does with its
     * first-to-last span. The raw interval is used on purpose: the spike cap compresses a slow
     * machine's frames (125ms recorded as 50ms), and summing the capped values would make coverage
     * unreachable on exactly the devices that need a downgrade the most.
     * @zh 样本真正覆盖的有效时长：各样本**未钳制**的原始帧间隔之和。挂起/后台的整段间隔不会被记
     * 样本，因此不会像 `getWindowSpanMs()` 的首尾跨度那样被"没渲染的时间"注水。刻意用原始间隔：
     * 单帧钳制会把慢机器的帧压扁（125ms 记成 50ms），累加钳制值会让"最该降档的设备"永远凑不够
     * 覆盖度。
     */
    public getCoverageMs (): number {
        let total = 0;
        for (let i = 0; i < this._samples.length; i++) {
            total += this._samples[i].coverageTime;
        }
        return total;
    }

    public getAverageFrameTimeMs (): number {
        const { length } = this._samples;
        if (length === 0) {
            return 0;
        }
        let sum = 0;
        for (let i = 0; i < length; i++) {
            sum += this._samples[i].frameTime;
        }
        return sum / length;
    }

    private _onBeforeUpdate (): void {
        const now = this._timeSource();
        let frameTime = now - this._lastTime;
        this._lastTime = now;
        if (frameTime <= 0) {
            return;
        }
        // 切后台/断点会造出一个"几十秒的帧间隔"。它一旦进窗口，平均帧时间会被拉到几十毫秒，
        // 恢复瞬间就误判降档（用户看到的是"切回来就变糊"）。这类间隔不是帧，直接丢弃；
        // _lastTime 已更新，下一帧的间隔仍然正确。
        if (frameTime > MAX_FRAME_DELTA_MS) {
            return;
        }
        // 单帧钳制：超过上限的间隔按上限记。挡的是 1~1000ms 之间的偶发尖刺 ——
        // 它们躲过了上面的丢弃，却会按原长度进均值：60fps 下窗口约 1200 个样本，
        // 20 个 300ms 的顿帧就能把均值抬 +24%（越过 10% 的触发线 → 误降档）。
        // 钳制只压缩"单帧的权重"，不改变"整段都慢"的判定 —— 持续高负载的每一帧都慢，钳制后仍然慢。
        // coverageTime 保留未钳制的原始间隔：覆盖度必须反映"真实渲染了多久"，
        // 否则 8fps 的机器每秒只攒 400ms，永远凑不够半个窗口、一档都不降。
        const coverageTime = frameTime;
        if (this._capMs > 0 && frameTime > this._capMs) {
            frameTime = this._capMs;
        }
        this._samples.push({ time: now, frameTime, coverageTime });
        const cutoff = now - this._windowSeconds * 1000;
        while (this._samples.length > 0 && this._samples[0].time < cutoff) {
            this._samples.shift();
        }
    }
}
