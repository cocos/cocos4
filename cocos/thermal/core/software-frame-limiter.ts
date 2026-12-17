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

/**
 * @en Persistent state of the thermal software frame limiter.
 * @zh 温控软件限帧器的持久状态。
 */
export interface FrameLimiterState {
    /** @en Accumulated time in milliseconds. @zh 累计时间（毫秒）。 */
    accumulator: number;
    /** @en Timestamp of the last callback, in milliseconds. @zh 上次回调的时间戳（毫秒）。 */
    lastTime: number;
}

/**
 * @en The only seam this limiter needs: the pacer's public tick callback. `Game` keeps its `Pacer`
 * private and exposes no accessor, so thermal reads that field and wraps `onTick`. The wrapper runs
 * *before* `Game._calculateDT()`, which is what keeps the simulation speed correct: a skipped frame
 * must not advance the director clock, otherwise 30fps would become half-speed simulation.
 * If `Game` ever renames the field, `SoftwareFrameLimiter.attach()` degrades to a no-op (the feature
 * stops limiting) instead of breaking the frame loop.
 * @zh 本限帧器唯一需要的接缝：pacer 的公开 tick 回调。`Game` 的 `Pacer` 是私有的且没有访问器，所以
 * 温控读取该字段并包装 `onTick`。包装点位于 `Game._calculateDT()` **之前**，这正是模拟速度正确的关键：
 * 被跳过的帧不能推进 director 时钟，否则 30fps 会变成半速模拟。
 * 如果引擎改了字段名，`SoftwareFrameLimiter.attach()` 会退化成 no-op（限帧失效），而不会打断帧循环。
 */
export interface FrameTickTarget {
    onTick: (() => void) | null;
}

/**
 * @en At or above this target frame rate, software limiting is never needed. Below it, some
 * platforms (notably WeChat mini games) silently ignore the preferred-frames request and keep
 * ticking at 60Hz.
 * @zh 目标帧率达到该值即不需要软件限帧。低于它时，部分平台（典型是微信小游戏）会静默忽略
 * preferred-frames 请求，仍然按 60Hz 出 tick。
 */
export const SOFTWARE_FRAME_LIMIT_THRESHOLD = 60;

/**
 * @en Reads the engine's live target frame rate. Optional: when supplied, an attached limiter
 * follows external changes (the app writing `game.frameRate`) instead of enforcing a stale target.
 * @zh 读取引擎当前的目标帧率。可选：提供后，已挂载的限帧器会跟随外部改动（业务直接写
 * `game.frameRate`），而不是一直执行过期目标。
 */
export type LiveFrameRateReader = () => number;

/**
 * @en Default policy for the thermal software frame limiter: only environments where the platform may
 * ignore a `< 60` request need it.
 * - Any mini-game platform (`MINIGAME`: WeChat / ByteDance / Alipay / Taobao / OPPO / vivo / Huawei…)
 *   and WeChat mini program: the preferred-frames request can be ignored, so the limiter is required.
 * - Web: pacer-web already throttles internally → must stay off to avoid double throttling.
 * - Native: the platform delivers ticks at the requested rate → not needed.
 * @zh 温控软件限帧的默认策略：只有"平台可能忽略 < 60 请求"的环境才需要。
 * - 任意小游戏平台（`MINIGAME`：微信 / 抖音 / 支付宝 / 淘宝 / OPPO / vivo / 华为…）与微信小程序：
 *   preferred-frames 请求可能被忽略 → 需要；
 * - Web：pacer-web 自己已按 _frameTime 节流 → 必须关闭，否则是双重节流；
 * - Native：平台按请求交付 tick → 不需要。
 */
export function defaultSoftwareFrameLimitEnabled (minigame: boolean, wechatMiniProgram: boolean): boolean {
    return minigame || wechatMiniProgram;
}

/**
 * @en Decides whether the current frame should be rendered, implementing software frame rate
 * limiting. When the target frame rate is at or above 60 (the default) or not set, every frame is
 * rendered, which is exactly the engine's previous behaviour (zero regression). For lower targets the
 * callback is throttled: RAF keeps firing at 60Hz, but only every N-th frame actually ticks.
 * Time the host spends slower than the target (or a pause/long GC) is dropped instead of repaid,
 * except for at most one interval: that single interval of credit is what keeps two callbacks of
 * 48ms/52ms at a 50ms target from being halved, and it bounds any recovery to at most one extra
 * frame, so a slow period is never followed by a replay burst at the old, faster pace.
 *
 * Limitation: a target that does not divide 60 evenly (e.g. 45 on a 60Hz display) produces uneven
 * frame intervals (16.7ms / 33.3ms alternating) and therefore judder. This is a physical limit of
 * software limiting, not a bug - thermal tiers should use divisors of 60 such as 30/20/15.
 * @zh 判断当前帧是否应渲染，实现软件限帧。目标帧率 >= 60（默认）或未设限时每帧都渲染，与引擎改动前
 * 完全一致（零回归）。目标更低时对回调节流：RAF 仍以 60Hz 触发，但每隔 N 帧才真正 tick。
 * 宿主比目标慢（或暂停、长 GC）的时间会被丢掉而不是补发，只保留最多一个间隔的"信用"：这一个间隔
 * 正是 50ms 目标下 48ms / 52ms 两次回调不被打成一半的原因，同时把恢复后的补帧上限压到最多 1 帧，
 * 所以慢一段之后不会用原来更快的节奏连发。
 *
 * 局限：不能整除 60 的目标帧率（如 60Hz 屏上的 45）会造成帧间隔不均（16.7ms / 33.3ms 交替）→
 * 抖动，这是软件限帧的物理限制而非 bug，温控档位建议用 30/20/15 这类 60 的整除档。
 *
 * NOTE: this limiter is NOT a no-op on Web/Native - it would run on every pacer tick. On Web the pacer
 * already throttles by itself (`_handleRAF`'s elapseFrame/frameCount), so enabling it there means
 * double throttling (extra dropped frames / phase drift). `SoftwareFrameLimiter` therefore only
 * attaches on the platforms returned by {@link defaultSoftwareFrameLimitEnabled}, and only while
 * thermal itself drives the rate below the project's original rate.
 * @zh 注意：这个限帧器在 Web/Native 上**不是 no-op** —— 它会挂在每一次 pacer tick 上。Web 的 pacer
 * 本身就会按 `_handleRAF` 的 elapseFrame/frameCount 节流，再叠一层就是双重节流（多丢帧/相位漂移）。
 * 所以 `SoftwareFrameLimiter` 只在 {@link defaultSoftwareFrameLimitEnabled} 允许的平台、且温度确实把帧率
 * 压到项目原帧率以下时才挂载。
 */
export function shouldRenderFrame (state: FrameLimiterState, now: number, targetFrameRate: number): boolean {
    // No limit, or target >= 60: render every frame (zero regression at the default 60fps).
    if (targetFrameRate <= 0 || targetFrameRate >= SOFTWARE_FRAME_LIMIT_THRESHOLD) {
        state.accumulator = 0;
        state.lastTime = now;
        return true;
    }
    const intervalMs = 1000 / targetFrameRate;
    // Clamp a backward clock jump to 0 so it cannot starve the limiter. No delta cap is needed:
    // the credit cap after the frame below drops every whole interval of forward backlog, however
    // large.
    // 时间源回退钳到 0，避免把累加器打成负数、反向多丢帧。正向欠账不论多大都会在下面那一帧之后
    // 被"信用封顶"丢掉，不需要再单独封顶单次 delta。
    const delta = Math.max(now - state.lastTime, 0);
    state.accumulator += delta;
    state.lastTime = now;
    if (state.accumulator < intervalMs) {
        return false; // Not enough accumulated time for one frame yet, skip.
    }
    // One callback can only render one frame. Subtract that frame's interval, then keep at most one
    // more interval of credit:
    // - a host slower than the target (or a pause / long GC) cannot build a replayable backlog, so
    //   recovering to 60fps does not replay the missed frames at full speed;
    // - normal jitter keeps the interval it already earned. Two callbacks of 48ms / 52ms add up to
    //   two intervals at a 50ms target; taking the modulo after one render threw the second interval
    //   away and cut the rate in half even though the host was already delivering frames on target.
    // 一次回调最多只能渲染一帧。扣掉这一帧的间隔后，最多再保留一个间隔的"信用"：
    // - 宿主比目标慢（或暂停、长 GC）时攒不出可回放的欠账，恢复后不会用满速补帧；
    // - 正常抖动保留已经挣到的那一个间隔：50ms 目标下 48ms / 52ms 两次回调正好是两帧，取余会把
    //   第二个间隔丢掉，宿主明明已按目标帧率回调却被砍成一半。
    state.accumulator -= intervalMs;
    if (state.accumulator > intervalMs) {
        state.accumulator = intervalMs;
    }
    return true;
}

/**
 * @en Wraps a pacer's `onTick` and drops frames so the engine really runs at `targetFrameRate` even
 * when the platform keeps ticking at 60Hz. Nothing is installed until `attach()` is called, and
 * `detach()` restores the exact original callback, so a game that never uses thermal is byte-for-byte
 * on the v4.0.0 code path.
 * @zh 包装 pacer 的 `onTick` 并丢帧，让引擎在平台仍按 60Hz 出 tick 时也真的按 `targetFrameRate` 运行。
 * `attach()` 之前什么都不装；`detach()` 精确还原原回调，所以不用温控的项目逐字节仍走 v4.0.0 的路径。
 */
export class SoftwareFrameLimiter {
    private _state: FrameLimiterState = { accumulator: 0, lastTime: 0 };
    private _targetFrameRate = SOFTWARE_FRAME_LIMIT_THRESHOLD;
    private _installedPacer: FrameTickTarget | null = null;
    private _originalOnTick: (() => void) | null = null;
    private _boundTick: (() => void) | null = null;

    /**
     * @param getPacer - Returns the pacer to wrap, or null when it is not available yet.
     * @param platformEnabled - Whether this platform needs software limiting at all (Web/Native: false).
     * @param readLiveFrameRate - Optional reader of the engine's current target frame rate. When
     *   supplied, every tick checks it: if the app wrote a new `game.frameRate`, the limiter follows
     *   that value (and detaches once it reaches the no-limit threshold) instead of keeping the
     *   target that thermal last wrote. Omitted in unit tests that drive `setTarget()` directly.
     * @zh 可选：读取引擎当前目标帧率的函数。提供后每次 tick 都会检查，业务直接改了
     * `game.frameRate` 时限帧器会跟随新值（达到"无需限帧"门槛后自动卸载），而不是继续执行温控
     * 上次写入的旧目标。单元测试直接驱动 `setTarget()` 时可以省略。
     */
    constructor (
        private readonly _getPacer: () => FrameTickTarget | null,
        private readonly _platformEnabled: boolean,
        private readonly _readLiveFrameRate?: LiveFrameRateReader,
    ) {
    }

    /** @en Whether the pacer's tick callback is currently wrapped. @zh 当前是否已包装 pacer 的 tick 回调。 */
    public get attached (): boolean {
        return this._installedPacer !== null;
    }

    /** @en The frame rate the limiter is currently enforcing. @zh 限帧器当前执行的目标帧率。 */
    public get targetFrameRate (): number {
        return this._targetFrameRate;
    }

    /** @en Updates the target frame rate. Does not attach by itself. @zh 更新目标帧率。本身不挂载。 */
    public setTarget (fps: number): void {
        if (Number.isFinite(fps) && fps > 0 && fps !== this._targetFrameRate) {
            this._targetFrameRate = fps;
            // The old accumulated budget belongs to the old target; start the new target fresh so a
            // change 60 → 30 cannot immediately pass a burst of frames with the 60fps budget.
            // 旧预算属于旧目标；换目标时重新计时，避免 60 → 30 时用 60fps 的余量先连发几帧。
            this._state = { accumulator: 0, lastTime: performance.now() };
        }
    }

    /**
     * @en Installs the wrapper around the current pacer's `onTick`. Returns whether it attached on
     * this call (false when already attached, when the platform does not need it, or before the pacer
     * exists). The frame clock starts fresh at the attach moment, so a stale `lastTime` can never
     * produce a burst of frames.
     * @zh 在 pacer 的 `onTick` 上安装包装。返回本次调用是否真正挂载（已挂载、平台不需要、pacer 尚未
     * 创建时返回 false）。计时从挂载时刻重新开始，旧的 `lastTime` 不会造成一次性连发。
     */
    public attach (): boolean {
        if (!this._platformEnabled) {
            return false;
        }
        const pacer = this._getPacer();
        if (!pacer) {
            return false;
        }
        const original = pacer.onTick;
        if (typeof original !== 'function') {
            return false;
        }
        if (this._installedPacer === pacer && pacer.onTick === this._boundTick) {
            return false;
        }
        this.detach();
        this._originalOnTick = original;
        this._boundTick = (): void => {
            // The app may have written `game.frameRate` behind thermal's back (project setFps,
            // another system, or a tier change that has not reached us yet). Follow the live value
            // every tick: keeping the stale target would leave an old 30fps clamp pressing on a
            // game that now asks for 60fps, with no further thermal call to release it.
            // 业务可能绕过温控直接写 `game.frameRate`（项目自己的 setFps、其他系统、或还没通知到
            // 温控的档位切换）。每次 tick 都跟随实时值：否则旧的 30fps 限帧会一直压在已经要 60fps
            // 的游戏上，而且没有下一次温控调用能把它放开。
            if (!this._syncTargetFromLive()) {
                original();
                return;
            }
            if (!shouldRenderFrame(this._state, performance.now(), this._targetFrameRate)) {
                return;
            }
            original();
        };
        pacer.onTick = this._boundTick;
        this._installedPacer = pacer;
        this._state = { accumulator: 0, lastTime: performance.now() };
        return true;
    }

    /**
     * @en Re-aligns the enforced target with the live `game.frameRate`. Returns false when limiting
     * is no longer needed (the target reached the no-limit threshold and the wrapper was detached),
     * so the caller must pass the current frame through.
     * @zh 把执行目标与实时 `game.frameRate` 对齐。返回 false 表示已不需要限帧（目标达到门槛并已
     * 卸载包装），调用方必须放行当前帧。
     */
    private _syncTargetFromLive (): boolean {
        if (!this._readLiveFrameRate) {
            return true;
        }
        const live = this._readLiveFrameRate();
        if (!Number.isFinite(live) || live <= 0 || live === this._targetFrameRate) {
            return true;
        }
        if (live >= SOFTWARE_FRAME_LIMIT_THRESHOLD) {
            this.detach();
            return false;
        }
        this.setTarget(live);
        return true;
    }

    /**
     * @en Restores the original `onTick` callback. Safe to call when not attached. The callback is only
     * restored if it is still our wrapper, so a callback replaced by someone else is never clobbered.
     * @zh 还原原始的 `onTick` 回调。未挂载时调用是安全的。只有当回调仍是我们的包装时才还原，
     * 别人替换过的回调不会被覆盖。
     */
    public detach (): void {
        const pacer = this._installedPacer;
        if (pacer && this._boundTick && pacer.onTick === this._boundTick && this._originalOnTick) {
            pacer.onTick = this._originalOnTick;
        }
        this._installedPacer = null;
        this._originalOnTick = null;
        this._boundTick = null;
        this._state = { accumulator: 0, lastTime: 0 };
    }
}
