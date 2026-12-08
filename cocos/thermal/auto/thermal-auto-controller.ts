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

import { ThermalController } from '../core/thermal-controller';
import type { ThermalExecutor } from '../core/thermal-controller';
import type { ThermalTierField } from '../core/tier-ladder';
import type { TierApplyChange } from '../core/actions/tier-action';
import { sanitizeAutoPolicy } from '../core/config-guard';
import type { ConfigGuard } from '../core/config-guard';
import type { MultiCameraDrsGuard } from '../core/multi-camera-drs-guard';
import type {
    FrameTimeSource,
    IFrameTimeSampler,
    IThermalAction,
    IFsrBinding,
    IThermalStrategy,
    ThermalActionDirection,
    ThermalActionLever,
    ThermalAutoPolicy,
    ThermalConfig,
} from '../core/types';

type ThermalLever = ThermalActionLever;

/**
 * @en The automatic state machine on top of the core controller. The engine levers (frame rate /
 * shading scale), the software frame limiter and the multi-camera DRS guard live in the `thermal`
 * unit; this unit only decides "when" the engine downgrades: sampling, threshold evaluation,
 * recovery probes and backoff.
 * @zh 基类控制器之上的自动状态机。引擎杠杆（帧率 / 分辨率）、软件限帧器与多相机 DRS 守卫都在
 * `thermal` 单元里；本单元只决定"何时"降档：采样、阈值判定、试探升档与退避。
 */
export class ThermalAutoController extends ThermalController implements ThermalExecutor {
    protected static readonly EVALUATE_INTERVAL_MS = 1000;
    protected static readonly RESUME_WARMUP_MS = 5000;
    /** 判定窗口里至少要有的样本数硬下限：只防"窗口几乎为空"，具体够不够看时间覆盖度。 */
    protected static readonly MIN_DECISION_SAMPLES_HARD = 4;
    /** 未实现 getWindowSpanMs 的采样器保持旧的条数门槛（不能因为拿不到覆盖度就放松保护）。 */
    protected static readonly MIN_DECISION_SAMPLES_LEGACY = 30;

    // ---- 试探升档的状态（只在自动模式有意义，core 不感知）----
    /**
     * 最近一次观察窗口里升上去的杠杆；一次升档可能同时动两个，所以是数组。
     * 空数组不是"没有观察窗"——它表示升到的是纯业务档位（只有 `onApply`，没动任何杠杆）：
     * 窗照样开、照样结算，失败记到档位级退避上（`_tierFailCount`）。
     */
    protected _upProbeLever: ThermalLever[] | null = null;
    protected _upProbeAt = 0;
    protected _frameRateFailCount = 0;
    protected _scaleFailCount = 0;
    protected _frameRateUpBlockedUntil = 0;
    protected _scaleUpBlockedUntil = 0;
    /** 当前观察窗口是否由"自动试探"打开（手动 stepUp 打开时不自动连升） */
    protected _probeIsAuto = false;
    protected _nextAutoProbeAt = 0;
    /**
     * 纯业务档位（只有 `onApply`，升/降档没动任何杠杆）的失败记账。
     * 这类档位没有 frameRate / scale 可记，`_frameRateFailCount` / `_scaleFailCount` 永远不会
     * 增加，`recoveryBackoffSeconds` 于是整条失效：失败后只按 `probeIntervalSeconds` 重排，
     * 退避期里仍会反复试探、反复切档。所以单开一份档位级记账。
     * @zh 纯业务档位的失败退避（不依赖杠杆）。
     */
    protected _tierFailCount = 0;
    protected _tierUpBlockedUntil = 0;

    constructor (
        config: ThermalConfig,
        sampler: IFrameTimeSampler,
        strategy: IThermalStrategy,
        frameRateAction: IThermalAction,
        scaleAction?: IThermalAction,
        readCurrentFps?: () => number,
        timeSource?: FrameTimeSource,
        guard?: ConfigGuard,
        fsr?: IFsrBinding,
        drsGuard?: MultiCameraDrsGuard,
    ) {
        super(config, sampler, strategy, frameRateAction, scaleAction, readCurrentFps, timeSource, guard, fsr, drsGuard);
        this._executor = this;
    }

    public onAfterUpdate (): void {
        this._onAfterUpdateAuto();
    }

    /**
     * @en This controller is only built by the thermal-auto unit, so the sampler and the strategy
     * always exist; this helper narrows away the base controller nullability in one place.
     * @zh 本控制器一定由 thermal-auto 构造，采样器与策略必然存在；这里集中收窄基类的可空类型。
     */
    private _autoParts (): { sampler: IFrameTimeSampler; strategy: IThermalStrategy } | null {
        const sampler = this._sampler;
        const strategy = this._strategy;
        return sampler && strategy ? { sampler, strategy } : null;
    }

    protected _resetTransientState (): void {
        super._resetTransientState();
        this._upProbeLever = null;
        this._upProbeAt = 0;
        this._probeIsAuto = false;
        this._nextAutoProbeAt = 0;
        this._frameRateFailCount = 0;
        this._scaleFailCount = 0;
        this._frameRateUpBlockedUntil = 0;
        this._scaleUpBlockedUntil = 0;
        this._tierFailCount = 0;
        this._tierUpBlockedUntil = 0;
    }

    /**
     * @en Resets everything (scene switch) and then re-arms the auto probe. `reset()` zeroes
     * `_nextAutoProbeAt` through `_resetTransientState()`; with a low tier and a light scene nothing
     * else would schedule it again (no DOWN event), so auto upgrade would stall silently — the same
     * "zero means both *never scheduled* and *probe started*" trap as the manual step paths.
     * @zh 全量重置（换场景）之后重新排期自动试探。`reset()` 会经 `_resetTransientState()` 把
     * `_nextAutoProbeAt` 清零；若此时处于较低档且场景轻载，就再没有 DOWN 事件来重新调度，
     * 自动升档会静默停摆——与手动升降档那条路径是同一个"0 既表示从未排期、又表示探针已启动"的坑。
     */
    public reset (): void {
        super.reset();
        this._rearmAutoProbeIfIdle(this._timeSource());
    }

    /**
     * @en Enables/disables the periodic recovery probe (auto upgrade) at runtime.
     * Disabling cancels any pending probe; the current level is kept as-is.
     * @zh 运行时开关"自动试探升档"。关闭时取消待执行的试探，当前档位保持不变。
     * 用途：同一套包跑「只降不升」/「降了会回升」两组对照，不必重新打包。
     */
    public setAutoUpgradeEnabled (enabled: boolean): void {
        this._config.enableAutoUpgrade = enabled;
        if (!enabled) {
            this._nextAutoProbeAt = 0;
        } else if (this._nextAutoProbeAt <= 0) {
            this._nextAutoProbeAt = this._timeSource() + this._probeIntervalMs;
        }
    }

    public isAutoUpgradeEnabled (): boolean {
        return !!this._config.enableAutoUpgrade;
    }

    /**
     * @en Turns the engine's automatic state machine on/off. In auto mode `setTier` / `stepDown` /
     * `stepUp` are refused with a warning — never implicitly switched to manual.
     * @zh 开关引擎的自动状态机。自动模式下 `setTier` / `stepDown` / `stepUp` 会被拒绝并告警 ——
     * 绝不隐式切手动。
     */
    public setAutoMode (enabled: boolean): void {
        if (this._autoMode === enabled) {
            return;
        }
        this._autoMode = enabled;
        if (enabled) {
            // 引擎接管：丢弃尚未应用的手动目标，不留半截状态。
            this._pendingTierIndex = null;
        }
    }

    /**
     * @en Read-only view of the mode: `'unset'` = `setAutoMode()` has never been called (the legacy
     * compatibility state: the automatic state machine runs AND the manual API is allowed),
     * `'auto'` = explicitly automatic (manual API refused), `'manual'` = explicitly manual (the
     * automatic state machine is skipped).
     * @zh 模式的只读三态：`'unset'` = 从未调用过 `setAutoMode()`（兼容态：自动状态机在跑，手动 API 也可用），
     * `'auto'` = 显式自动（手动 API 被拒），`'manual'` = 显式手动（自动状态机不跑）。
     */
    public getMode (): 'auto' | 'manual' | 'unset' {
        if (this._autoMode === null) {
            return 'unset';
        }
        return this._autoMode ? 'auto' : 'manual';
    }

    /**
     * @en Whether auto mode was explicitly enabled. Deliberately === true: it must agree with the
     * `setTier` / `stepDown` / `stepUp` guards, which only refuse when auto mode was explicitly
     * turned on. Use `getMode()` when the three states matter.
     * @zh 是否显式开启了自动模式。刻意用 === true：它必须和 `setTier` / `stepDown` / `stepUp`
     * 的守卫一致 —— 只有显式开启自动模式时那些入口才会被拒。需要区分三态时用 `getMode()`。
     */
    public isAutoMode (): boolean {
        return this._autoMode === true;
    }

    /**
     * @en Sets the auto-mode policy. Validated once here (never per frame, the numeric range clamp); fields that
     * are omitted are left untouched.
     * @zh 设置自动模式参数。在这里校验一次（绝不每帧做，数值范围钳制）；没提供的字段保持不变。
     */
    public setAutoPolicy (policy: ThermalAutoPolicy): void {
        const clamped = sanitizeAutoPolicy(policy || {});
        if (clamped.triggerPercent !== undefined) {
            this._config.triggerPercent = clamped.triggerPercent;
            this._strategy?.setThreshold(clamped.triggerPercent);
        }
        if (clamped.cooldownSeconds !== undefined) {
            this._config.cooldownSeconds = clamped.cooldownSeconds;
            this._strategy?.setCooldownSeconds(clamped.cooldownSeconds);
        }
        if (clamped.probeIntervalSeconds !== undefined) {
            this._config.probeIntervalSeconds = clamped.probeIntervalSeconds;
        }
        if (clamped.recoveryProbeSeconds !== undefined) {
            this._config.recoveryProbeSeconds = clamped.recoveryProbeSeconds;
        }
        if (clamped.recoveryBackoffSeconds !== undefined) {
            this._config.recoveryBackoffSeconds = clamped.recoveryBackoffSeconds;
        }
        if (clamped.recoveryBackoffMaxSeconds !== undefined) {
            this._config.recoveryBackoffMaxSeconds = clamped.recoveryBackoffMaxSeconds;
        }
        if (clamped.warmupSeconds !== undefined) {
            this._config.warmupSeconds = clamped.warmupSeconds;
        }
        if (clamped.windowSeconds !== undefined) {
            // 滑动窗口长度只能影响后续 resume() 的对齐（采样器窗口在构造时固定）。
            this._config.windowSeconds = clamped.windowSeconds;
        }
        if (clamped.spikeCapFactor !== undefined) {
            this._config.spikeCapFactor = clamped.spikeCapFactor;
            // 立即按新倍数刷新采样器上限，不必等下一次降档。
            this._syncFrameTimeCap(1000 / Math.max(1, this._readCurrentFps()));
        }
        if (clamped.enableAutoUpgrade !== undefined) {
            this.setAutoUpgradeEnabled(clamped.enableAutoUpgrade);
        }
    }

    /**
     * @en Pauses sampling (used during loading).
     * @zh 暂停采样（加载期用）。
     */
    public pause (): void {
        if (this._paused) {
            return;
        }
        this._paused = true;
        this._sampler?.stop();
    }

    /**
     * @en Resumes sampling. The old window is discarded and a warm-up starts. The warm-up is at least
     * as long as the sampling window, otherwise the first decisions would run on a half-empty window.
     * @zh 恢复采样。丢弃暂停前的窗口并重新预热；预热长度至少对齐采样窗长度，
     * 否则恢复后的头几次决策会建立在"半空的窗口"上（噪声更大、容易误判）。
     */
    public resume (): void {
        if (!this._paused) {
            return;
        }
        const sampler = this._sampler;
        if (!sampler) {
            return;
        }
        this._paused = false;
        sampler.start();
        sampler.reset();
        const now = this._timeSource();
        // 窗口长度优先取采样器自己报的；注入的 mock 没实现该字段时退回配置值（默认 20s）。
        const windowSeconds = sampler.windowSeconds ?? this._config.windowSeconds ?? 20;
        this._warmupUntil = now + Math.max(ThermalAutoController.RESUME_WARMUP_MS, windowSeconds * 1000);
        this._lastEvaluateAt = now;
        // 校正时机之一：恢复后场景可能被外部改过画质，索引按杠杆真实状态对齐。
        this._correctedTierIndex(true);
    }

    private get _recoveryProbeMs (): number {
        return (this._config.recoveryProbeSeconds ?? 15) * 1000;
    }

    /** 采样窗长度（毫秒）。升档观察期不会超过它：平均帧时间只覆盖窗内的样本。 */
    private get _samplingWindowMs (): number {
        const windowSeconds = this._sampler?.windowSeconds ?? this._config.windowSeconds ?? 20;
        return Math.max(1, windowSeconds) * 1000;
    }

    /** 一次升档观察实际要等的时长：不超过采样窗（平均值只覆盖窗内的样本）。 */
    private get _probeWindowMs (): number {
        return Math.min(this._recoveryProbeMs, this._samplingWindowMs);
    }

    /**
     * @en Whether the sampler holds enough evidence for a decision that needs `requiredSpanMs` of
     * coverage. Both directions share this one rule: a downgrade needs half a sampling window, an
     * upgrade probe needs 90% of its observation period. A thin window is the same lie in both
     * cases — a backgrounded app returns with one or two frames, and a verdict on those either
     * rolls a healthy upgrade back or downgrades on one wake-up stall. Samplers without
     * `getWindowSpanMs` keep the legacy 30-sample gate; samplers without `getSampleCount` keep the
     * old "no count check" behaviour.
     * @zh 采样器里的证据够不够支撑一次判定（`requiredSpanMs` 是这次判定需要的覆盖时长）。
     * 升档观察与降档判定共用这一条：降档要覆盖半个采样窗，升档要覆盖观察期的 90%。窗口太薄在
     * 两个方向上都是错误证据 —— 切后台回来只有一两帧，拿它判要么把撑住的升档降回去，要么被一帧
     * 唤醒卡顿误降档。覆盖度优先用 `getCoverageMs()`（未钳制的原始帧间隔之和）：首尾跨度会把
     * 挂起/后台的整段间隔算进去，切回来一两秒就能凑够；没有该接口时回退到 `getWindowSpanMs()`。没有
     * `getWindowSpanMs` 的采样器保持旧的 30 条门槛；没有 `getSampleCount` 的保持"不查条数"。
     */
    private _hasEnoughEvidence (requiredSpanMs: number): boolean {
        const sampler = this._sampler;
        if (!sampler) {
            return true;
        }
        const span = typeof sampler.getWindowSpanMs === 'function'
            ? sampler.getWindowSpanMs()
            : undefined;
        // 覆盖度优先用"有效帧时间之和"：首尾跨度会把挂起/后台的整段间隔算进去。
        const coverage = typeof sampler.getCoverageMs === 'function'
            ? sampler.getCoverageMs()
            : span;
        const minCount = coverage === undefined
            ? ThermalAutoController.MIN_DECISION_SAMPLES_LEGACY
            : ThermalAutoController.MIN_DECISION_SAMPLES_HARD;
        const count = typeof sampler.getSampleCount === 'function'
            ? sampler.getSampleCount()
            : Number.POSITIVE_INFINITY;
        if (count < minCount) {
            return false;
        }
        return coverage === undefined || coverage >= requiredSpanMs;
    }

    private get _probeIntervalMs (): number {
        return (this._config.probeIntervalSeconds ?? 60) * 1000;
    }

    private _evaluate (): void {
        if (this._paused) {
            return;
        }
        // 显式 setAutoMode(false)（纯手动）后，引擎不再做阈值判定/冷却/退避/试探升档/
        // 分辨率有效性探针。手动档位（setTier / stepDown / stepUp）不受影响；采样器继续跑。
        if (this._autoMode === false) {
            return;
        }
        const parts = this._autoParts();
        if (!parts) {
            return;
        }
        const sampler = parts.sampler;
        const strategy = parts.strategy;
        const now = this._timeSource();
        if (now < this._warmupUntil) {
            return;
        }
        if (this._warmupUntil !== Number.NEGATIVE_INFINITY) {
            // 预热刚结束：打上 -Infinity 标记，只清一次窗口。
            // 必须清空：平均帧时间按"帧"平均，启动阶段的加载卡顿、着色器编译/资源上传会把
            // 均值抬高 triggerPercent；warmupSeconds = 0（测试/无预热）则跳过清窗，
            // 保持"下一帧就能判定"的语义。
            this._warmupUntil = Number.NEGATIVE_INFINITY;
            if (this._warmupMs > 0) {
                sampler.reset();
                return;
            }
        }

        const avgMs = sampler.getAverageFrameTimeMs();
        if (avgMs <= 0) {
            return; // 滑动窗口为空。
        }

        // 升档观察期用它自己的证据结算：拿升档后攒下的平均帧时间和当前预算比，超线就失败，
        // 记失败并立即降回一档。它不查降档门槛，也不等降档判定 —— 两个方向彻底解耦，
        // 但窗口是否"够厚"共用同一条判定（见 _hasEnoughEvidence）。
        if (this._updateRecoveryProbe(now, avgMs)) {
            return; // 已经因升档失败降回一档，本拍不再走降档判定。
        }

        // 判定门槛：降档要覆盖半个采样窗（升档观察期在 _updateRecoveryProbe 里按自己的长度判）。
        // 以采样器的实际窗口为准：采样器窗口在构造时固定，`setAutoPolicy({ windowSeconds })` 只改
        // _config，按 config 算覆盖度会要求一个采样器永远达不到的跨度（5s 采样器 + config 30s → 15s）。
        if (!this._hasEnoughEvidence(this._samplingWindowMs * 0.5)) {
            return;
        }

        // 预算不能缓存：降档后当前帧率就变了。
        const targetMs = 1000 / this._readCurrentFps();
        // 跟着预算走：降到 30fps 后预算变 33ms，钳制上限也应变成 100ms，否则会把正常的 33ms 帧也压掉。
        this._syncFrameTimeCap(targetMs);
        const action = strategy.update(avgMs, targetMs);
        if (action === 'DOWN') {
            this._doStepDown(avgMs, targetMs, now, false);
            // 降档后：若启用自动升档，启动（或重置）试探计时，到 probeIntervalSeconds 后尝试升档。
            if (this._config.enableAutoUpgrade) {
                this._nextAutoProbeAt = now + this._probeIntervalMs;
            }
        } else if (this._config.enableAutoUpgrade) {
            // 负载平稳：若启用自动升档，检查是否到了自动试探升档的时间。
            this._maybeAutoProbe(now);
        }
    }

    /**
     * 自动试探升档：软温控没有"负载变轻"的被动信号，只能定期主动升一档、观察能否稳住。
     * 到点且不在观察期内、不在退避期内，就做一次 scale-first 的自动试探。
     */
    private _maybeAutoProbe (now: number): void {
        if (this._nextAutoProbeAt <= 0 || now < this._nextAutoProbeAt) {
            return;
        }
        if (this._upProbeLever) {
            // 正在观察上一次升档的成败，本轮不叠加试探。
            return;
        }
        if (now < this._tierUpBlockedUntil) {
            // 纯业务档位失败后的退避：到期再试，别在退避期里反复切档。
            this._nextAutoProbeAt = this._tierUpBlockedUntil;
            return;
        }
        this._nextAutoProbeAt = 0;
        const moved = this._stepUpByLadder(false, 0, 0, now);
        if (moved) {
            this._probeIsAuto = true;
            return;
        }
        // 没动成有两种情况，必须分开处理：
        //   1) 两个杠杆都到底（全性能）→ 无需再试；
        //   2) 被退避挡住 → 必须把下一次试探排到退避到期时刻。
        // 否则：`_nextAutoProbeAt` 已被清零，而"预算内"没有 DOWN 事件来重新调度，
        // 探针就永久停摆 —— 静止场景（没有负载波动）里表现为"升档机制彻底失效"。
        const blockedUntil = Math.max(
            this._isUpBlocked('scale', now) ? this._scaleUpBlockedUntil : 0,
            this._isUpBlocked('frameRate', now) ? this._frameRateUpBlockedUntil : 0,
            this._tierUpBlockedUntil > now ? this._tierUpBlockedUntil : 0,
        );
        if (blockedUntil > now) {
            // 退避到期再试；退避可能比 probeInterval 长，这里直接对齐到到期时刻。
            this._nextAutoProbeAt = blockedUntil;
        }
    }

    /**
     * @en Settles the upgrade probe on its own evidence. The up-step clears the sampler, so after
     * `recoveryProbeSeconds` the window holds only post-upgrade samples: compare their average
     * frame time with the current budget. Staying on the trigger line means the upgrade held;
     * exceeding it means the upgrade failed, so the failure is counted, the window is closed and
     * the tier is stepped back down immediately — no downgrade gate involved.
     *
     * The window is only settled once it holds enough valid foreground samples (see
     * {@link _hasEnoughEvidence}): a backgrounded app comes back with one or two frames, and a
     * verdict on those would roll back a healthy upgrade. Until then the probe simply stays open.
     * A failed probe on a business-only tier (no lever changed) is counted against the tier, so
     * `recoveryBackoffSeconds` covers those tiers too.
     * @zh 升档观察期用"自己的证据"结算：升档清空了采样窗，观察期到点时窗里全是升档后的样本，
     * 直接拿平均帧时间和当前预算比。没有超触发线 = 撑住了；超了 = 升档失败，记失败、关窗，
     * 并立即降回一档（不必等降档门槛，也不参与降档判定）。
     *
     * 到点不等于有证据：窗口里必须有足够的有效前台样本（见 {@link _hasEnoughEvidence}），
     * 切后台回来只有一两帧时窗继续开着，不结算；纯业务档位（没动任何杠杆）失败的记账落到
     * 档位级退避上，让 `recoveryBackoffSeconds` 也覆盖这类档位。
     * @returns 是否已经因失败降回一档（true 时本拍不再走降档判定）。
     */
    private _updateRecoveryProbe (now: number, avgMs: number): boolean {
        if (!this._upProbeLever) {
            return false;
        }
        // 观察期不会超过采样窗：平均值只覆盖窗内的样本，多等没有意义。
        const probeMs = this._probeWindowMs;
        if (now - this._upProbeAt < probeMs) {
            return false;
        }
        if (!this._hasEnoughEvidence(probeMs * 0.9)) {
            // 证据不足（典型：切后台 25 秒回来只有两帧）：窗继续开着，等覆盖够了再结算。
            return false;
        }

        const levers = this._upProbeLever;
        const wasAuto = this._probeIsAuto;
        this._upProbeLever = null;
        this._probeIsAuto = false;

        const targetMs = 1000 / this._readCurrentFps();
        const trigger = (this._config.triggerPercent ?? 10) / 100;
        // 与降档判定同一条线：差值达到 triggerPercent 就算"没撑住"。
        const held = targetMs > 0 && avgMs < targetMs * (1 + trigger);

        if (held) {
            if (levers.length === 0) {
                // 纯业务档位撑住了：清零档位级失败计数，退避不再累计。
                this._tierFailCount = 0;
                this._tierUpBlockedUntil = 0;
            }
            for (const lever of levers) {
                this._resetRecoveryFailCount(lever);
            }
            if (wasAuto) {
                // 自动试探成功：立即继续下一档（不等 probeIntervalSeconds），直到升满或某档失败。
                this._nextAutoProbeAt = now;
            }
            return false;
        }

        // 升档失败：按实际动过的杠杆记失败、退避翻倍，然后立即降回一档。
        this._recordRecoveryFailure(levers, now);
        if (this._config.enableAutoUpgrade) {
            this._nextAutoProbeAt = now + this._probeIntervalMs;
        }
        this._doStepDown(avgMs, targetMs, now, false);
        return true;
    }

    /**
     * @en Hook override: an automatic downgrade while the probe is still open (before the probe's
     * own verdict) also means the previous upgrade failed, so the failed levers are counted and
     * their backoff doubles. The probe normally settles on its own at `recoveryProbeSeconds`; this
     * is the backstop for a downgrade that happens first.
     * @zh 钩子覆写：观察窗还开着就发生了自动降档（还没到探针自己的结算点），同样说明升档失败，
     * 按杠杆记失败并让退避翻倍。探针通常会在观察期到点时自己结算，这里是兜底。
     */
    protected _doStepDown (preAvgMs: number, targetMs: number, now: number, force: boolean): boolean {
        // 观察期内又降档 = 上次升档失败：记录失败、退避翻倍。
        const probeLevers = this._upProbeLever;
        const inProbeWindow = !force && !!probeLevers && now - this._upProbeAt <= this._probeWindowMs;
        if (inProbeWindow && probeLevers) {
            this._recordRecoveryFailure(probeLevers, now);
        }
        this._upProbeLever = null;
        // 观察期内降档 = 上一轮试探失败；顺手清掉"自动试探"标记，避免接下来的手动 stepUp
        // 被观察期结算误判成自动试探、提前触发自动连升。
        this._probeIsAuto = false;

        // 阶梯是唯一路径：降档 = index + 1 整档应用。
        const moved = this._stepDownByLadder(force, preAvgMs, targetMs);
        if (force && moved) {
            // 手动降档成功：和 setTier() 同一契约——窗作废、不记失败，但排期必须重排。
            // 不能按"刚才有没有窗"来排：`_nextAutoProbeAt` 在探针启动时已被清零，而手动
            // 降档可能发生在根本没有窗的时候（首个探针之前、或自动探针链升到顶之后），
            // 那些场景同样会永久停摆。已经排过（> 0）时 `_rearmAutoProbeIfIdle` 不动它，
            // 所以不会翻倍；自动路径（force=false）也不走这里——_evaluate() 的 DOWN 分支与
            // _updateRecoveryProbe() 的失败分支各自排过。
            this._rearmAutoProbeIfIdle(now);
        }
        return moved;
    }

    /**
     * @en Hook override: a manual up-step opens a probe window that is not an "automatic probe", so
     * the auto loop must not chain more upgrades when the window succeeds.
     * @zh 钩子覆写：手动升档打开观察窗，但不算"自动试探"，所以观察期结束后自动循环不会接着连升。
     */
    protected _doStepUp (preAvgMs: number, targetMs: number, now: number, force: boolean): boolean {
        const moved = this._stepUpByLadder(force, preAvgMs, targetMs, now);
        if (moved) {
            this._probeIsAuto = false;
            if (force) {
                // 手动升档打开的新窗结算时 wasAuto=false、不会再排期；这里先排一次，
                // 否则探针启动时清零的 _nextAutoProbeAt 会让升档永久停摆。
                this._rearmAutoProbeIfIdle(now);
            }
        }
        return moved;
    }

    /** 升档字段：在上层的基础上叠加逐杠杆退避窗口。 */
    protected _upTierFields (force: boolean, now: number): ThermalTierField[] {
        const fields: ThermalTierField[] = [];
        if (this._frameRateEnabled && (force || !this._isUpBlocked('frameRate', now))) {
            fields.push('frameRate');
        }
        if (this._scaleAction && this.isScaleEnabled() && (force || !this._isUpBlocked('scale', now))) {
            fields.push('scale');
        }
        fields.reverse();
        return fields;
    }

    /** 记下本次升档打开的观察窗（基类在推进后、通知前回调）。 */
    protected _onTierAdvanced (direction: ThermalActionDirection, changes: TierApplyChange[], now: number): void {
        if (direction === 'UP') {
            this._upProbeLever = changes.map((change) => change.lever);
            this._upProbeAt = now;
        }
    }

    /**
     * @en An explicit tier change (`setTier()` flush / `setDowngradeLadder()` / `setBase()`, and the
     * manual `stepDown()` / `stepUp()` paths) owns the levers from now on, so a pending
     * upgrade-observation window no longer describes anything: it is voided without counting a
     * failure (a manual downgrade is not evidence that the last upgrade failed). Auto-upgrade is
     * re-armed, because `_nextAutoProbeAt` is zeroed when a probe starts: leaving it at 0 with the
     * probe gone would stop probing for good in a quiet scene (no DOWN event left to reschedule it).
     * @zh 显式改档（`setTier()` 落盘 / `setDowngradeLadder()` / `setBase()`，以及手动
     * `stepDown()` / `stepUp()`）之后杠杆归业务所有，挂着的升档观察窗不再描述任何东西：作废它，
     * 但不记失败（手动降档不是"上次升档失败"的证据）。同时把自动升档重新排期：探针启动时会把
     * `_nextAutoProbeAt` 清零，探针没了却停在 0，静止场景就再也没有 DOWN 事件来重新调度，
     * 升档会永久停摆。
     */
    protected _onExplicitTierApply (): void {
        this._voidProbeWindow(this._timeSource());
    }

    /** @en Re-arms auto-upgrade when it is enabled but the schedule has been zeroed. @zh 自动升档还开着、但排期已被清零时，重新排到 now + probeInterval。 */
    private _rearmAutoProbeIfIdle (now: number): void {
        if (this._config.enableAutoUpgrade && this._nextAutoProbeAt <= 0) {
            this._nextAutoProbeAt = now + this._probeIntervalMs;
        }
    }

    /** @en Voids the pending upgrade window without counting a failure, and keeps auto-upgrade from stalling. @zh 作废挂着的升档观察窗（不记失败），并保证自动升档不会因此停摆。 */
    private _voidProbeWindow (now: number): void {
        if (!this._upProbeLever) {
            return;
        }
        this._upProbeLever = null;
        this._probeIsAuto = false;
        this._rearmAutoProbeIfIdle(now);
    }

    /** 记录一次升档失败（一次升档可能同时动了两个杠杆，所以按杠杆列表逐个记）。 */
    private _recordRecoveryFailure (levers: ThermalLever[], now: number): void {
        if (levers.length === 0) {
            // 纯业务档位（只有 onApply）升/降档没动任何杠杆，没有 frameRate / scale 可记 ——
            // 若不单开一份记账，`recoveryBackoffSeconds` 对这类档位整条失效，退避期内仍会
            // 按 probeIntervalSeconds 反复试探、反复切档。
            this._tierFailCount += 1;
            this._tierUpBlockedUntil = now + this._recoveryBackoffMs(this._tierFailCount);
            return;
        }
        for (const lever of levers) {
            if (lever === 'frameRate') {
                this._frameRateFailCount += 1;
                this._frameRateUpBlockedUntil = now + this._recoveryBackoffMs(this._frameRateFailCount);
            } else {
                this._scaleFailCount += 1;
                this._scaleUpBlockedUntil = now + this._recoveryBackoffMs(this._scaleFailCount);
            }
        }
    }

    private _recoveryBackoffMs (failCount: number): number {
        const baseMs = (this._config.recoveryBackoffSeconds ?? 60) * 1000;
        const maxMs = (this._config.recoveryBackoffMaxSeconds ?? 600) * 1000;
        return Math.min(baseMs * (2 ** (failCount - 1)), maxMs);
    }

    private _resetRecoveryFailCount (lever: ThermalLever): void {
        if (lever === 'frameRate') {
            this._frameRateFailCount = 0;
        } else {
            this._scaleFailCount = 0;
        }
    }

    private _isUpBlocked (lever: ThermalLever, now: number): boolean {
        return now < (lever === 'frameRate' ? this._frameRateUpBlockedUntil : this._scaleUpBlockedUntil);
    }

    private _onAfterUpdateAuto (): void {
        // setTier() 的目标在帧末统一应用（同帧多次只应用一次）；它不能被下面的评估节流挡住。
        if (this._pendingTierIndex !== null) {
            this._flushPendingTier();
        }
        const now = this._timeSource();
        if (now - this._lastEvaluateAt < ThermalAutoController.EVALUATE_INTERVAL_MS) {
            return;
        }
        this._lastEvaluateAt = now;
        this._evaluate();
    }
}
