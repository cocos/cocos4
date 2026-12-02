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

import { ThermalController } from '../core/thermal-controller';
import type { ThermalExecutor } from '../core/thermal-controller';
import { director, DirectorEvent } from '../../game/director';
import type { MultiCameraDrsGuard } from './multi-camera-drs-guard';
import type { ThermalTierField } from '../core/tier-ladder';
import type { TierApplyChange } from '../core/actions/tier-action';
import { sanitizeAutoPolicy } from '../core/config-guard';
import type { ConfigGuard } from '../core/config-guard';
import type {
    FrameTimeSource,
    IFrameTimeSampler,
    IThermalAction,
    IFsrBinding,
    IThermalStrategy,
    ThermalActionLever,
    ThermalAutoPolicy,
    ThermalConfig,
} from '../core/types';

type ThermalLever = ThermalActionLever;
/** scale 动作带 `forceScale`（守卫抬回原生分辨率时用），测试替身可以不带。 */
type DrsScaleAction = IThermalAction & { forceScale?: (scale: number) => void };
/** scale 比较精度（1.0 是"原生分辨率"的哨兵值）。 */
const DRS_EPSILON = 1e-6;

/** 某些杠杆可选实现 getTiers（测试替身可能没有） */
type LeverWithTiers = IThermalAction & { getTiers?: () => number[] };

export class ThermalAutoController extends ThermalController implements ThermalExecutor {
    protected static readonly EVALUATE_INTERVAL_MS = 1000;
    protected static readonly RESUME_WARMUP_MS = 5000;
    /** 判定窗口里至少要有的样本数（窗口刚清空时均值没有统计意义） */
    protected static readonly MIN_DECISION_SAMPLES = 30;

    // ---- 试探升档的状态（只在自动模式有意义，core 不感知）----
    /** 最近一次观察窗口里升上去的杠杆；一次升档可能同时动两个，所以是数组 */
    protected _upProbeLever: ThermalLever[] | null = null;
    protected _upProbeAt = 0;
    protected _frameRateFailCount = 0;
    protected _scaleFailCount = 0;
    protected _frameRateUpBlockedUntil = 0;
    protected _scaleUpBlockedUntil = 0;
    /** 当前观察窗口是否由"自动试探"打开（手动 stepUp 打开时不自动连升） */
    protected _probeIsAuto = false;
    protected _nextAutoProbeAt = 0;
    /** 只读多相机 DRS 守卫；null = 不做守卫（core-only 或测试替身） */
    private _drsGuard: MultiCameraDrsGuard | null = null;
    /** 当前是否被守卫拦下（分辨率不可降） */
    private _drsBlocked = false;
    /** 被守卫拦下那一刻的缩放值；解除时按它恢复（1.0 = 本来就没降，无需恢复） */
    private _drsBlockedScale = 1;
    private _drsAttached = false;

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
        super(config, sampler, strategy, frameRateAction, scaleAction, readCurrentFps, timeSource, guard, fsr);
        this._executor = this;
        this._drsGuard = drsGuard ?? null;
    }

    public manualStepDown (): boolean {
        return this._doStepDown(0, 0, this._timeSource(), true);
    }

    public manualStepUp (): boolean {
        const moved = this._stepUpByLadder(true, 0, 0, this._timeSource());
        if (moved) {
            // 手动升档打开的观察窗不能被当成自动试探：否则观察期结束后会自动接着连升。
            this._probeIsAuto = false;
        }
        return moved;
    }

    public onAfterUpdate (): void {
        this._onAfterUpdateAuto();
    }

    /**
     * @en Enables the loop and attaches the read-only multi-camera DRS guard (only when one was
     * injected). The guard listens to `DirectorEvent.BEFORE_RENDER`: that event is emitted right after
     * the engine rebuilds `director.root.cameraList` and right before the pipeline builds its
     * per-camera configs, so a camera created during this frame's update is seen on the very same frame.
     * @zh 启用循环并挂上只读的多相机 DRS 守卫（只在注入了守卫时）。守卫监听
     * `DirectorEvent.BEFORE_RENDER`：该事件在引擎重建 `director.root.cameraList` 之后、管线构建
     * per-camera 配置之前触发，所以本帧 update 里新建的相机能在**同一帧**被看到。
     */
    public enable (): void {
        super.enable();
        if (this._drsGuard && this._scaleAction && !this._drsAttached) {
            director.on(DirectorEvent.BEFORE_RENDER, this._onDrsBeforeRender, this);
            this._drsAttached = true;
        }
    }

    public disable (): void {
        if (this._drsAttached) {
            director.off(DirectorEvent.BEFORE_RENDER, this._onDrsBeforeRender, this);
            this._drsAttached = false;
        }
        this._drsBlocked = false;
        this._drsBlockedScale = 1;
        super.disable();
    }

    /**
     * @en Per-frame guard: when several full-pipeline (3D) cameras share a render window, the global
     * shading scale is forced back to 1.0 before the pipeline reads it, and the warning is emitted
     * once. When the situation clears, the scale is restored to the value captured at the moment the
     * guard engaged, so the downgrade capability returns without re-enabling thermal.
     * @zh 每帧守卫：同窗口有多台完整管线（3D）相机时，在管线读取之前把全局缩放抬回 1.0，并只告警一次。
     * 情况消失后把缩放恢复到**被拦那一刻**记下的值，无需重新 enable 就能恢复降档能力。
     */
    private _onDrsBeforeRender (): void {
        const guard = this._drsGuard;
        const scaleAction = this._scaleAction as DrsScaleAction | undefined;
        if (!guard || !scaleAction || !this.isScaleEnabled()) {
            return;
        }
        const status = guard.check();
        if (status.blocked) {
            if (!this._drsBlocked) {
                this._drsBlocked = true;
                // 记"被拦那一刻的档位"而不是索引：索引会因 tolerance=1 的校正指回 scale=1.0 的档。
                this._drsBlockedScale = scaleAction.getCurrent();
                guard.warnBlockedOnce(status);
            }
            // 本帧的 update 里可能刚加了第二台相机：在管线读取 scale 之前抬回原生分辨率。
            if (scaleAction.getCurrent() < 1 - DRS_EPSILON) {
                scaleAction.forceScale?.(1);
            }
            return;
        }
        if (!this._drsBlocked) {
            return;
        }
        // 多相机情况消失：只恢复缩放（不碰帧率），值取被拦那一刻的快照。
        this._drsBlocked = false;
        const blockedScale = this._drsBlockedScale;
        this._drsBlockedScale = 1;
        if (blockedScale < 1 - DRS_EPSILON) {
            scaleAction.forceScale?.(blockedScale);
        }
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
        this._drsBlocked = false;
        this._drsBlockedScale = 1;
    }

    /**
     * @en Enables/disables the scale lever at runtime. Disabling restores the original scale and
     * FSR state; the controller then uses the frame-rate lever only. The generated ladder drops the
     * resolution steps, because they are no longer reachable.
     * @zh 运行时启用/禁用 scale 杠杆。禁用时还原原缩放和 FSR，控制器只使用帧率杠杆；
     * 生成的阶梯会去掉分辨率台阶，因为它们已经走不到。
     */
    public setScaleEnabled (enabled: boolean): void {
        this._scaleAction?.setEnabled?.(enabled);
        // 禁用会还原 scale：索引必须按杠杆实际状态重新对齐，否则会指向和实际不符的档。
        this._correctedTierIndex(true, 0);
        // 杠杆可用性变了 → 阶梯可描述的档位也变了（axes 阶梯才需要；user 阶梯原样保留）。
        this._rebuildLadder();
    }

    public isScaleEnabled (): boolean {
        return this._scaleAction ? (this._scaleAction.isEnabled?.() ?? true) : false;
    }

    /**
     * @en Enables/disables the frame-rate lever at runtime. When disabled the controller only uses
     * the scale lever — useful for isolating "what does lowering resolution alone buy".
     * @zh 运行时启用/禁用帧率杠杆。禁用后控制器只使用分辨率杠杆——
     * 用来单独衡量"只降分辨率"能带来多少收益（用于隔离单个杠杆）。
     */
    public setFrameRateEnabled (enabled: boolean): void {
        if (this._frameRateEnabled === enabled) {
            return;
        }
        this._frameRateEnabled = enabled;
        if (!enabled) {
            // 禁用时把帧率还原成原值，否则会留一个"已降但不会再升"的档位
            this._frameRateAction.restore();
        }
        this._correctedTierIndex(true, 0);
        // 杠杆可用性变了 → 阶梯可描述的档位也变了（axes 阶梯才需要；user 阶梯原样保留）。
        this._rebuildLadder();
    }

    public isFrameRateEnabled (): boolean {
        return this._frameRateEnabled;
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
     * @en Replaces the scale tier ladder at runtime (developer dashboard).
     * Resets the lever to the top tier; the level is recomputed from the real lever state.
     * @zh 运行时替换分辨率档位梯度（两轴配置 / 运行时调参入口；已设用户阶梯时忽略）。杠杆回到最高档，档位按真实状态重算。
     */
    public setScaleTiers (tiers: number[]): void {
        this._setLeverTiers('scale', tiers);
    }

    /** 当前分辨率档位梯度（不含 1.0 与地板） */
    public getScaleTiers (): number[] {
        const action = this._scaleAction as LeverWithTiers | undefined;
        return action?.getTiers?.() ?? [];
    }

    /** 当前帧率档位梯度（不含原值与地板） */
    public getFrameRateTiers (): number[] {
        const action = this._frameRateAction as LeverWithTiers;
        return action?.getTiers?.() ?? [];
    }

    /** 运行时替换帧率档位梯度（两轴配置 / 运行时调参入口；已设用户阶梯时忽略） */
    public setFrameRateTiers (tiers: number[]): void {
        this._setLeverTiers('frameRate', tiers);
    }

    /**
     * @en Shared implementation of the two axis setters: the user ladder wins, otherwise replace the
     * lever's own tier table, rebuild the ladder and re-align the index with the real lever state.
     * @zh 两个两轴 setter 的共用实现：用户阶梯优先；否则替换杠杆自己的档位表、重建阶梯，
     * 再按杠杆真实状态对齐索引。
     */
    private _setLeverTiers (kind: 'scale' | 'frameRate', tiers: number[]): void {
        const method = kind === 'scale' ? 'setScaleTiers' : 'setFrameRateTiers';
        if (this._userLadder !== null) {
            this._guard.warnOnce(`axes:${method}`, `[Thermal] setDowngradeLadder() already set the ladder; ${method}() ignored (would replace it)`);
            return;
        }
        const action: any = kind === 'scale' ? this._scaleAction : this._frameRateAction;
        if (!action || typeof action.setTiers !== 'function') {
            return;
        }
        action.setTiers(tiers);
        // 档位表变了，阶梯里"每一档长什么样"也就变了：重建后再按真实杠杆状态对齐索引。
        this._rebuildLadder();
        this._correctedTierIndex(true, 0);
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
            this._strategy.setThreshold(clamped.triggerPercent);
        }
        if (clamped.cooldownSeconds !== undefined) {
            this._config.cooldownSeconds = clamped.cooldownSeconds;
            this._strategy.setCooldownSeconds(clamped.cooldownSeconds);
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
        this._sampler.stop();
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
        this._paused = false;
        this._sampler.start();
        this._sampler.reset();
        const now = this._timeSource();
        // 窗口长度优先取采样器自己报的；注入的 mock 没实现该字段时退回配置值（默认 20s）。
        const windowSeconds = this._sampler.windowSeconds ?? this._config.windowSeconds ?? 20;
        this._warmupUntil = now + Math.max(ThermalAutoController.RESUME_WARMUP_MS, windowSeconds * 1000);
        this._lastEvaluateAt = now;
        // 校正时机之一：恢复后场景可能被外部改过画质，索引按杠杆真实状态对齐。
        this._correctedTierIndex(true);
    }

    private get _recoveryProbeMs (): number {
        return (this._config.recoveryProbeSeconds ?? 15) * 1000;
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
                this._sampler.reset();
                return;
            }
        }

        this._updateRecoveryProbe(now);

        const avgMs = this._sampler.getAverageFrameTimeMs();
        if (avgMs <= 0) {
            return; // 滑动窗口为空。
        }

        // 窗口里样本太少时不许判定。
        // 触发场景：预热结束 reset 之后、resume 之后、手动 stepUp 之后，窗口是"半空"的；
        // 微信开发者工具/后台节流时每个 tick 间隔接近 1s，但 993ms < MAX_FRAME_DELTA_MS(1000) 不会被丢弃，
        // 于是"一个 993ms 的假帧"直接变成 avg=993ms（diff +5858%）→ 误降一档。
        // 实际运行时同样会发生（GC 长停顿、切前后台的边缘情况），所以按样本数兜底，而不是只靠时间阈值。
        if (this._sampler.getSampleCount) {
            if (this._sampler.getSampleCount() < ThermalAutoController.MIN_DECISION_SAMPLES) {
                return;
            }
        }

        // 预算不能缓存：降档后当前帧率就变了。
        const targetMs = 1000 / this._readCurrentFps();
        // 跟着预算走：降到 30fps 后预算变 33ms，钳制上限也应变成 100ms，否则会把正常的 33ms 帧也压掉。
        this._syncFrameTimeCap(targetMs);
        const action = this._strategy.update(avgMs, targetMs);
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
        );
        if (blockedUntil > now) {
            // 退避到期再试；退避可能比 probeInterval 长，这里直接对齐到到期时刻。
            this._nextAutoProbeAt = blockedUntil;
        }
    }

    private _updateRecoveryProbe (now: number): void {
        if (!this._upProbeLever) {
            return;
        }
        if (now - this._upProbeAt <= this._recoveryProbeMs) {
            return;
        }
        // 升上去的杠杆撑过了整个观察期：清掉它们的失败计数。
        for (const lever of this._upProbeLever) {
            this._resetRecoveryFailCount(lever);
        }
        this._upProbeLever = null;
        if (this._probeIsAuto) {
            // 自动试探成功：立即继续下一档（不等 probeIntervalSeconds），直到升满或某档失败。
            this._probeIsAuto = false;
            this._nextAutoProbeAt = now;
        }
    }

    /**
     * @en Downgrade driven by the ladder: applyTier(index + 1) applied as a whole tier, so a tier
     * that changes several fields changes all of them (in `TIER_FIELDS` order: frame rate, then
     * resolution). A failed advance is a plain `false`; there is no per-lever fallback.
     * @zh 由阶梯驱动的降档：applyTier(index + 1) 整档应用，所以"一档改多项"会全部应用
     * （按 `TIER_FIELDS` 顺序：先帧率、再分辨率）。推进失败就是普通的 `false`，没有逐杠杆兜底。
     */
    private _stepDownByLadder (force: boolean, preAvgMs: number, targetMs: number): boolean {
        const tierAction = this._tierAction;
        const ladder = tierAction ? tierAction.getLadder() : [];
        if (!tierAction || ladder.length < 2) {
            return false;
        }
        const current = this._correctedTierIndex(true);
        const target = current + 1;
        if (target >= ladder.length) {
            return false;   // 已在阶梯底部
        }
        const changes: TierApplyChange[] = [];
        tierAction.applyTier(target, { fields: this._allowedTierFields(), changes });
        // 区分两种"没有变化"：
        //  - 这一档本来就想动杠杆，但被过滤挡住（杠杆无效 / 已到地板 / 字段被禁）→ 索引不动，返回 false；
        //  - 这一档本来就不动杠杆（业务档位 / 空档）→ 照常推进索引并触发回调，
        //    否则阶梯会卡在这种档位上，自动循环再也降不下去。
        if (changes.length === 0 && this._tierNeedsLeverChange(ladder[target])) {
            return false;
        }
        // 档位是事实来源：即使这一档没有改动任何杠杆（业务档位 / 空档），也要把索引推进过去并触发回调，
        // 否则阶梯会在这种档位上"卡住不动"（stepDown 永远 false），自动循环再也降不下去。
        // 真正的"到底"只由 target >= ladder.length 判定。
        this._sampler.reset();
        this._setTierIndex(target);
        // 校正时机之三：applyTier 之后核对一次（杠杆可能因地板/禁用没走满）。
        this._correctedTierIndex(true);
        this._notifyTierChange(force ? 'manual' : 'auto');
        // 一字段一事件：下游按"一次动作 = 一根杠杆"聚合，合并成一条会让统计错乱。
        for (const change of changes) {
            this._emitAction(
                'DOWN',
                change.lever,
                change.from,
                change.to,
                force ? 'manual' : 'trigger',
                preAvgMs,
                targetMs,
            );
        }
        return true;
    }

    /**
     * @en Upgrade driven by the ladder: applyTier(index - 1). The fields are applied in reverse
     * order (resolution first, then frame rate), so a step back up is the inverse of the fixed
     * downgrade order.
     * @zh 由阶梯驱动的升档：applyTier(index - 1)。字段按反向顺序应用（先分辨率、再帧率），
     * 与固定的降档顺序互为逆序。
     */
    private _stepUpByLadder (force: boolean, preAvgMs: number, targetMs: number, now: number): boolean {
        const tierAction = this._tierAction;
        const ladder = tierAction ? tierAction.getLadder() : [];
        if (!tierAction || ladder.length < 2) {
            return false;
        }
        const current = this._correctedTierIndex(true);
        const target = current - 1;
        if (target < 0) {
            return false;   // 已在 base
        }
        const fields: ThermalTierField[] = [];
        if (this._frameRateEnabled && (force || !this._isUpBlocked('frameRate', now))) {
            fields.push('frameRate');
        }
        if (this._scaleAction && this.isScaleEnabled() && (force || !this._isUpBlocked('scale', now))) {
            fields.push('scale');
        }
        fields.reverse();
        const changes: TierApplyChange[] = [];
        tierAction.applyTier(target, { fields, changes });
        // 同降档：被过滤挡住才返回 false；业务档位/空档照常推进索引。
        if (changes.length === 0 && this._tierNeedsLeverChange(ladder[target])) {
            return false;
        }
        this._sampler.reset();
        this._setTierIndex(target);
        // applyTier 之后核对一次（杠杆可能因地板/禁用没走满）。
        this._correctedTierIndex(true);
        this._upProbeLever = changes.map((change) => change.lever);
        this._upProbeAt = now;
        this._notifyTierChange(force ? 'manual' : 'auto');
        for (const change of changes) {
            this._emitAction(
                'UP',
                change.lever,
                change.from,
                change.to,
                force ? 'manual' : 'recover',
                preAvgMs,
                targetMs,
            );
        }
        return true;
    }

    private _doStepDown (preAvgMs: number, targetMs: number, now: number, force: boolean): boolean {
        // 观察期内又降档 = 上次升档失败：记录失败、退避翻倍。
        const probeLevers = this._upProbeLever;
        const inProbeWindow = !force && !!probeLevers && now - this._upProbeAt <= this._recoveryProbeMs;
        if (inProbeWindow && probeLevers) {
            this._recordRecoveryFailure(probeLevers, now);
        }
        this._upProbeLever = null;
        // 观察期内降档 = 上一轮试探失败；顺手清掉"自动试探"标记，避免接下来的手动 stepUp
        // 被观察期结算误判成自动试探、提前触发自动连升。
        this._probeIsAuto = false;

        // 阶梯是唯一路径：降档 = index + 1 整档应用。
        return this._stepDownByLadder(force, preAvgMs, targetMs);
    }
    /** 记录一次升档失败（一次升档可能同时动了两个杠杆，所以按杠杆列表逐个记）。 */
    private _recordRecoveryFailure (levers: ThermalLever[], now: number): void {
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
