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

import { warn as debugWarn } from '../../core/platform/debug';
import { director, DirectorEvent } from '../../game/director';
import { game } from '../../game';
import { TIER_FIELDS, clampTierIndex, ladderFromAxes, resolveBase, validateLadder } from './tier-ladder';
import type { ThermalTierField } from './tier-ladder';
import { TierAction } from './actions/tier-action';
import type { TierApplyChange } from './actions/tier-action';
import { buildLevels } from './actions/levels';
import { ConfigGuard, sanitizeConfig, sanitizeTriggerPercent } from './config-guard';
import type {
    FrameTimeSource,
    IFrameTimeSampler,
    IThermalAction,
    IThermalFsr,
    IThermalStrategy,
    ThermalActionDirection,
    ThermalActionEvent,
    ThermalActionLever,
    ThermalConfig,
    ThermalLadderOptions,
    ThermalState,
    ThermalTier,
    ThermalTierChangeReason,
} from './types';

const TIER_EPSILON = 1e-6;

/** 某些杠杆可选实现 getTiers（测试替身可能没有） */
type LeverWithTiers = IThermalAction & { getTiers?: () => number[] };

const MSG_AUTO_MISSING = '[Thermal] thermal-auto is not enabled; tier changes are not applied to the engine';

/**
 * game.frameRate 读取口径。
 */
export function defaultReadCurrentFps (): number {
    const fr = game.frameRate;
    const n = typeof fr === 'number' ? fr : parseInt(fr, 10);
    return Number.isFinite(n) && n > 0 ? n : 60;
}

export function defaultTimeSource (): number {
    return performance.now();
}

/** 由 thermal-auto 在构造后注册：没有 auto 时 core 只维护档位/回调，不写引擎字段。 */
export interface ThermalExecutor {
    manualStepDown(): boolean;
    manualStepUp(): boolean;
    onAfterUpdate(): void;
}

export class ThermalController {
    /**
     * 单帧钳制的倍数：单帧帧时间最多按「当前预算 × 3」计入窗口。
     * 挡的是 1~1000ms 之间的偶发尖刺（GC、资源加载、开发者工具节流）——
     * 这类间隔躲过了 MAX_FRAME_DELTA_MS 的丢弃，却会按原长度进均值：
     * 60fps 下窗口约 1200 个样本，20 个 300ms 的顿帧就能把均值抬 +24%，越过 10% 触发线 → 误降档。
     * 取 3：真实掉到 20fps（50ms）的每一帧仍按原值记入，只有比"当前预算慢 3 倍以上"的才算尖刺。
     */
    private static readonly DEFAULT_SPIKE_CAP_FACTOR = 3;
    protected _config: ThermalConfig;
    protected _sampler: IFrameTimeSampler;
    protected _strategy: IThermalStrategy;
    protected _frameRateAction: IThermalAction;
    protected _frameRateEnabled = true;
    protected _scaleAction?: IThermalAction;
    protected _readCurrentFps: () => number;
    protected _timeSource: FrameTimeSource;
    // _tierIndex: 档位索引，0 = base（基准档），+1 = 沿降档阶梯降一档，-1 = 升一档。
    // 索引 0 恒等于 base。
    // 有真实杠杆状态可读时，档位按杠杆实际状态校正，所以外部绕过控制器
    // 直接改 shadingScale/frameRate（DRS 循环、screen.resolutionScale）也不会让索引失真。
    private _tierIndex = 0;
    /** 基准档 + 降档阶梯（base 与阶梯定义）：由两轴配置按双轴展开生成，执行侧按索引推进。 */
    protected _tierAction: TierAction | null = null;
    /** 设表那一刻的运行时快照，作为 base；阶梯重建时一直沿用它，不会被"当前已降档"污染。 */
    private _tierBase: ThermalTier = {};
    /**
     * 阶梯来源。一旦用户调用 setDowngradeLadder()，来源变成 user，此后两轴 setter 一律忽略
     */
    /** 用户阶梯的原始（增量）表：setBase() 后要按新 base 重新展开，所以必须留着原文。 */
    /** 用户阶梯；null = 还在用两轴自动生成的阶梯 */
    protected _userLadder: ThermalTier[] | null = null;
    /**
     * setTier() 记录的目标档位。只记录、不立即 apply；帧末 AFTER_UPDATE 统一应用一次。
     */
    protected _pendingTierIndex: number | null = null;
    private _tierChangeCb: ((index: number, tier: ThermalTier) => void) | null = null;
    /**
     * 自动模式三态（帧末统一应用 / 手动/自动互斥）：
     * - `null`（默认，未调用 setAutoMode）= 现网兼容态：引擎自动判定 + 手动 API 都可用；
     * - `true`  = 引擎自动，`setTier` / `stepDown` / `stepUp` 一律 no-op + warn；
     * - `false` = 纯手动：引擎不再做阈值判定/冷却/退避/试探/有效性探针，手动 API 完全可用。
     * 之所以默认不是 `true`：当前所有既有用例都在"引擎自动 + 手动可用"下跑，这个默认值必须保住。
     */
    protected _autoMode: boolean | null = null;
    /** 数值范围钳制：参数范围保护 + 每个参数名只 warn 一次（实例级） */
    protected _guard = new ConfigGuard();
    /** 上一次 `_notifyTierChange()` 通知出去的索引，作为 `onApply` 上下文的 `previous`。 */
    private _notifiedTierIndex = 0;
    private _actionCb: ((event: ThermalActionEvent) => void) | null = null;
    private _enabled = false;
    protected _paused = false;
    protected _lastEvaluateAt = -Infinity;
    /** 预热结束时间；Number.NEGATIVE_INFINITY = 没有预热（未启用或预热已结束） */
    protected _warmupUntil = Number.NEGATIVE_INFINITY;
    protected _executor: ThermalExecutor | null = null;
    private _fsr: IThermalFsr | null = null;
    private _lastSeenScale = Number.NaN;

    /**
     * @param config - Thermal config (also carries the orchestration tunables).
     * @param sampler - Frame time sampler.
     * @param strategy - Thermal strategy (decision maker).
     * @param frameRateAction - Frame rate action (executed after the resolution action on downgrade).
     * @param scaleAction - Optional resolution action (executed first on downgrade when available).
     * @param readCurrentFps - Injectable current-frame-rate reader. Defaults to reading game.frameRate.
     * @param timeSource - Injectable timestamp source (used by tests). Defaults to performance.now.
     */
    constructor (
        config: ThermalConfig,
        sampler: IFrameTimeSampler,
        strategy: IThermalStrategy,
        frameRateAction: IThermalAction,
        scaleAction?: IThermalAction,
        readCurrentFps?: () => number,
        timeSource?: FrameTimeSource,
        guard?: ConfigGuard,
        fsr?: IThermalFsr,
    ) {
        this._config = config;
        this._sampler = sampler;
        this._strategy = strategy;
        this._frameRateAction = frameRateAction;
        this._scaleAction = scaleAction;
        this._readCurrentFps = readCurrentFps ?? defaultReadCurrentFps;
        this._timeSource = timeSource ?? defaultTimeSource;
        this._guard = guard ?? new ConfigGuard();
        this._fsr = fsr ?? null;
        // 数值范围钳制：参数范围保护在构造时做一次，不在每帧读取时做。
        sanitizeConfig(this._config);
        // 基准档 = 构造那一刻的运行时快照。
        this._tierBase = resolveBase(undefined, () => ({
            frameRate: this._frameRateAction.getCurrent(),
            scale: this._scaleAction ? this._scaleAction.getCurrent() : undefined,
        }));
        this._rebuildLadder();
    }

    /** @en Whether the scale lever is enabled. @zh scale 杠杆是否启用。 */
    public isScaleEnabled (): boolean {
        return this._scaleAction ? (this._scaleAction.isEnabled?.() ?? true) : false;
    }

    /**
     * @en Rebuilds "base + ladder" from the two-axis configuration (two-axis expansion: the two-axis model is the
     * staircase expansion of base + ladder; the order is fixed frame rate first, then resolution).
     * Called at construction and whenever the tier tables change.
     *
     * The axis sequences are built with `buildLevels()` — the same function each lever uses — so the
     * ladder describes exactly the levels the lever can actually reach, including the floor
     * (`minScale` / `minFrameRate`, sanitized by the facade and written back into the config).
     * Reading the raw tier tables instead would silently drop the floor tier: with minScale = 0.6
     * the lever walks 1.0 → 0.85 → 0.70 → 0.60, while a raw-table ladder stops at 0.70 and every
     * index past 2 would be out of range.
     * @zh 按两轴配置重建"base + 阶梯"（两轴模型是 base + 阶梯的楼梯式展开，
     * 顺序固定为先帧率、再分辨率）。构造时以及档位表变化时调用。
     *
     */
    protected _rebuildLadder (): void {
        if (this._userLadder !== null) {
            // 用户阶梯是唯一事实来源：两轴配置不再参与（双轴展开规则的最后一条）。
            this._setLadder(validateLadder(this._userLadder, this._tierBase));
            return;
        }
        const scaleTiers = this._scaleAction && this.isScaleEnabled()
            ? this._readTiers(this._scaleAction, this._config.scaleTiers, 'scale')
            : [];
        const frameRateTiers = this._frameRateEnabled
            ? this._readTiers(this._frameRateAction, this._config.frameRateTiers, 'frameRate')
            : [];
        const ladder = ladderFromAxes({
            scale: this._axisLevels(this._scaleAction, scaleTiers, this._tierBase.scale, this._config.minScale),
            frameRate: this._axisLevels(this._frameRateAction, frameRateTiers, this._tierBase.frameRate, this._config.minFrameRate),
        }, this._tierBase);
        this._setLadder(ladder);
    }

    /**
     * @en Installs a flattened ladder into the executor and re-clamps the current index into it.
     * @zh 把展开后的阶梯装进执行器，并把当前索引钳进新表。
     */
    private _setLadder (ladder: ThermalTier[]): void {
        if (this._tierAction) {
            this._tierAction.setLadder(ladder);
        } else {
            this._tierAction = new TierAction(ladder, {
                frameRateAction: this._frameRateAction,
                scaleAction: this._scaleAction,
            });
        }
        // 内部换表：索引静默钳进新表（用户输入同样静默钳制，见 _clampTierIndexTo）。
        this._tierAction.setCurrent(this._tierIndex);
    }

    /**
     * @en Builds one axis' level sequence, floor included, exactly like the lever does. When the
     * floor is unknown (direct construction in tests) it falls back to the lowest declared tier, so
     * the sequence is identical to the raw tier table.
     * @zh 生成一根轴的档位序列（含地板），与杠杆的算法一致。地板未知时（测试里直接构造控制器）
     * 退回"表里最小的档"，序列与原始档位表一致。
     */
    private _axisLevels (
        action: IThermalAction | undefined,
        tiers: number[],
        base: number | undefined,
        floor: number | undefined,
    ): number[] {
        if (!action || tiers.length === 0 || base === undefined || !Number.isFinite(base)) {
            return tiers;
        }
        const resolvedFloor = Number.isFinite(floor as number) ? (floor as number) : Math.min.apply(null, tiers);
        return buildLevels(base, tiers, resolvedFloor);
    }

    /**
     * @en Reads a lever's tier table: the lever's own table wins (a runtime `setScaleTiers()` must be
     * reflected in the ladder), the config value is the fallback for simple test doubles. Values are
     * filtered by the per-item range, because a ladder tier outside it is unreachable by design.
     * @zh 读一个杠杆的档位表：杠杆自己的表优先（运行时 `setScaleTiers()` 必须反映到阶梯上），
     * 简单的测试替身没有该接口时退回配置值。数值按数值范围钳制的每项范围过滤 —— 越界档位本来就不可达。
     */
    private _readTiers (action: IThermalAction, fallback: number[] | undefined, kind: ThermalTierField): number[] {
        const getTiers = (action as LeverWithTiers).getTiers;
        const tiers: number[] | undefined = typeof getTiers === 'function' ? getTiers.call(action) : undefined;
        const list: number[] = Array.isArray(tiers) ? tiers : (fallback ?? []);
        return list.filter((value) => Number.isFinite(value) && (kind === 'scale'
            ? value >= 0.3 && value <= 1
            : value >= 15));
    }

    /**
     * @en Sets the tier index and mirrors it into the executor.
     * @zh 设置档位索引，并同步给执行器。
     */
    protected _setTierIndex (next: number): void {
        this._tierIndex = next;
        this._tierAction?.setCurrent(next);
    }

    /**
     * @en Runtime snapshot of both levers, used as the `base` source.
     * @zh 两个杠杆的运行时快照，作为 base 的来源。
     */
    private _snapshotTier (): ThermalTier {
        return {
            frameRate: this._frameRateAction.getCurrent(),
            scale: this._scaleAction ? this._scaleAction.getCurrent() : undefined,
        };
    }

    /**
     * @en The corrector. The ladder owns the index; this only disagrees when the levers landed on a
     * tier `tolerance` steps away from the index (default 1) — something outside the controller
     * rewrote the quality (DRS loop, `screen.resolutionScale`, hand-written
     * `pipeline.shadingScale`). In that case the tier the levers actually sit on wins, with a
     * one-shot warn. When the levers match no tier at all (e.g. a field of the tier was skipped
     * because its lever is disabled), the ladder index is kept: the ladder is the source of truth.
     *
     * @zh 校正器。索引归阶梯所有：只有"杠杆实际所在档与索引相距超过 `tolerance` 档"（默认 1）时
     * 才纠正 —— 那意味着控制器之外有人改了画质（DRS 循环、`screen.resolutionScale`、
     * 手写 `pipeline.shadingScale`）。此时以杠杆实际所在的那一档为准，并只提醒一次。
     * 杠杆对不上任何一档时（例如某一档的字段因其杠杆被禁用而跳过了），保留阶梯索引：
     * 事实来源是阶梯，不是杠杆。
     */
    protected _correctedTierIndex (write: boolean, tolerance = 1): number {
        const measured = this._tierIndexFromLevers();
        if (measured === null || Math.abs(measured - this._tierIndex) <= tolerance) {
            return this._tierIndex;
        }
        this._guard.warnOnce('tier-index-drift', `[Thermal] tier index (${this._tierIndex}) != lever tier (${measured}); using the actual state`);
        if (write) {
            this._setTierIndex(measured);
        }
        return measured;
    }

    /**
     * @en Reverse lookup: which ladder tier do the levers currently sit on? `null` when they match no
     * tier (out-of-band value, or a partially applied tier). Derived from the real lever values on
     * purpose: a "sum of steps" counter only holds for the two-axis staircase and breaks as soon as
     * one tier changes two fields.
     * @zh 反查：杠杆当前落在阶梯的哪一档？对不上任何一档时返回 `null`（外部改过的值，或只应用了部分
     * 字段的档）。必须用杠杆实际值推导："步数求和"只对两轴楼梯成立，一档改两项就失效。
     */
    private _tierIndexFromLevers (): number | null {
        const ladder = this._tierAction ? this._tierAction.getLadder() : [];
        if (ladder.length === 0) {
            return null;
        }
        const scale = this._scaleAction ? this._scaleAction.getCurrent() : undefined;
        const frameRate = this._frameRateAction.getCurrent();
        const matches = (tier: ThermalTier): boolean => {
            const scaleOk = tier.scale === undefined || scale === undefined
                || Math.abs(tier.scale - scale) <= TIER_EPSILON;
            const frameRateOk = tier.frameRate === undefined
                || Math.abs(tier.frameRate - frameRate) <= TIER_EPSILON;
            return scaleOk && frameRateOk;
        };
        if (this._tierIndex >= 0 && this._tierIndex < ladder.length && matches(ladder[this._tierIndex])) {
            return this._tierIndex;
        }
        // 当前索引对不上（外部改过杠杆）：取离当前索引最近的匹配项。
        let best: number | null = null;
        for (let i = 0; i < ladder.length; i++) {
            if (!matches(ladder[i])) {
                continue;
            }
            if (best === null || Math.abs(i - this._tierIndex) < Math.abs(best - this._tierIndex)) {
                best = i;
            }
        }
        return best;
    }

    /**
     * @en The fields this step may apply: a disabled lever is skipped. Fields keep `TIER_FIELDS`
     * order, so "one tier changes both" applies frame rate first. A tier that changes both fields is
     * not blocked: partial application is expected for an index-driven ladder.
     * @zh 这一步允许应用的字段：被禁用的杠杆跳过。字段顺序沿用 `TIER_FIELDS`，所以"一档改两项"
     * 先应用帧率。同时改两项的档不会被卡住（部分应用是预期行为）。
     */
    protected _allowedTierFields (): ThermalTierField[] {
        const scaleAllowed = !!this._scaleAction && this.isScaleEnabled();
        const fields: ThermalTierField[] = [];
        for (const field of TIER_FIELDS) {
            if (field === 'frameRate' && !this._frameRateEnabled) {
                continue;
            }
            if (field === 'scale' && !scaleAllowed) {
                continue;
            }
            fields.push(field);
        }
        return fields;
    }

    /**
     * @en Whether applying `tier` would actually move a lever relative to the current values.
     * Used by `setTier()` to tell "same index, already there" apart from "same index, but the
     * levers drifted away from the tier" (e.g. an explicit base that differs from the runtime
     * snapshot). A business tier (only `onApply`) never needs a lever change.
     * @zh 这一档相对当前杠杆状态是否需要移动杠杆。`setTier()` 用它区分"同档且已到位"和
     * "同档但杠杆被外部改走了"（例如显式 base 与运行时快照不同）。业务档（只写 `onApply`）
     * 永远不需要移动杠杆。
     */
    protected _tierNeedsLeverChange (tier: ThermalTier | undefined): boolean {
        if (!tier) {
            return false;
        }
        const fps = this._frameRateEnabled ? this._frameRateAction.getCurrent() : undefined;
        const scale = this._scaleAction ? this._scaleAction.getCurrent() : undefined;
        for (const field of TIER_FIELDS) {
            const want = tier[field];
            const now = field === 'frameRate' ? fps : scale;
            if (typeof want === 'number' && typeof now === 'number' && Math.abs(want - now) > TIER_EPSILON) {
                return true;
            }
        }
        return false;
    }

    /**
     * @en Moves the levers to `index` without emitting `onAction` and without resetting the
     * sampler. Used when "restore to base" or "install the ladder" must make the engine match the
     * tier, but is not a down/up action (callers still fire `onTierChange` / `onApply`).
     * @zh 把杠杆移动到 `index`，不触发 `onAction`、不清采样窗口。用于"回到 base"或"装表"：
     * 这些场景必须让引擎等于该档，但它们不是一次降/升档动作（回调仍由调用方发）。
     */
    private _applyTierSilently (index: number): void {
        if (!this._tierAction) {
            return;
        }
        const fields = this._allowedTierFields();
        if (fields.length === 0) {
            return;
        }
        this._tierAction.applyTier(index, { fields });
    }

    /**
     * @en Fires `onTierChange` and the tier's own `onApply` for the current index.
     * The engine fields are already applied when this runs, so a callback only has to make the
     * *business* side match the tier.
     * @zh 用当前索引与档位触发 `onTierChange`，以及该档自己的 `onApply`。
     * 执行到这里时引擎字段已经改完，回调只需要把业务侧调成这一档该有的样子。
     */
    protected _notifyTierChange (reason: ThermalTierChangeReason = 'auto'): void {
        // `previous` 取"上一次通知过的索引"而不是 `_tierIndex` 的历史值：切档过程中
        // `_correctedTierIndex()` 可能再改一次索引，用后者会把 previous 记成中间值。
        const previous = this._notifiedTierIndex;
        this._notifiedTierIndex = this._tierIndex;
        const tier = this._tierAction ? this._tierAction.getTier(this._tierIndex) : null;
        if (this._tierChangeCb) {
            this._tierChangeCb(this._tierIndex, tier || {});
        }
        const onApply = tier?.onApply;
        if (typeof onApply !== 'function') {
            return;
        }
        // 用户代码一律隔离：抛异常不能打断状态机，否则一次误写会把降档循环整个卡死。
        try {
            onApply({
                index: this._tierIndex,
                previous,
                tier: tier as ThermalTier,
                reason,
            });
        } catch (e) {
            debugWarn(`[Thermal] tier[${this._tierIndex}].onApply threw and was isolated: ${String(e)}`);
        }
    }

    /**
     * @en Silently clamps a user-supplied tier index into [0, length - 1].
     * @zh 把用户给的档位索引静默钳进 [0, length - 1]。
     */
    private _clampTierIndexTo (length: number, index: number): number {
        return clampTierIndex(length, index);
    }

    /**
     * @en Applies the tier requested by `setTier()` — at most once per frame, at the end of the
     * frame, so a burst of calls in the same frame costs one render-target rebuild instead of N
     * (end-of-frame application). Only a real lever change counts as "applied"; a no-op target leaves the index alone.
     * @zh 应用 `setTier()` 请求的档位 —— 每帧最多一次、在帧末，同帧多次调用只付一次渲染目标重建的
     * 代价（帧末统一应用）。只有杠杆真的动了才算"应用"；空操作的目标不改索引。
     */
    protected _flushPendingTier (): void {
        const target = this._pendingTierIndex;
        this._pendingTierIndex = null;
        if (target === null) {
            return;
        }
        if (!this._executor) {
            // thermal-auto 被裁剪：档位索引/回调照常走，但不写引擎字段。
            this._setTierIndex(target);
            this._notifyTierChange('manual');
            this._guard.warnOnce(
                'thermal-auto:missing',
                MSG_AUTO_MISSING,
            );
            return;
        }
        if (!this._tierAction) {
            return;
        }
        const fields = this._allowedTierFields();
        if (fields.length === 0) {
            return;
        }
        const changes: TierApplyChange[] = [];
        this._tierAction.applyTier(target, { fields, changes });
        if (changes.length === 0) {
            return;
        }
        this._sampler.reset();
        this._setTierIndex(target);
        // 校正时机：applyTier 之后核对一次（杠杆可能因地板/禁用没走满）。
        this._correctedTierIndex(true);
        this._notifyTierChange('manual');
        for (const change of changes) {
            this._emitAction(
                change.to < change.from ? 'DOWN' : 'UP',
                change.lever,
                change.from,
                change.to,
                'manual',
                0,
                0,
            );
        }
    }

    /**
     * @en Starts the loop: starts the sampler and registers the AFTER_UPDATE listener.
     * @zh 启动循环：启动采样器并注册 AFTER_UPDATE 监听。
     */
    public enable (): void {
        if (this._enabled) {
            return;
        }
        this._enabled = true;
        this._paused = false;
        this._resetTransientState();
        this._sampler.start();
        this._syncFrameTimeCap(1000 / defaultReadCurrentFps());
        this._warmupUntil = this._timeSource() + this._warmupMs;
        this._lastEvaluateAt = -Infinity;
        // 校正时机：场景切换/外部改过画质后，索引按杠杆真实状态对齐。
        this._correctedTierIndex(true);
        this._applyTierSilently(this._tierIndex);
        director.on(DirectorEvent.AFTER_UPDATE, this._onAfterUpdate, this);
    }

    /**
     * 把单帧钳制上限同步给采样器：上限 = 当前帧时间预算 × 有效倍数。
     * 有效倍数取 config.spikeCapFactor，缺省 3；0 / 负数已在配置校验里钳到 1。
     * 采样器可以不实现该方法（自定义采样器），缺省时不做钳制。
     */
    protected _syncFrameTimeCap (targetMs: number): void {
        if (targetMs <= 0) {
            return;
        }
        const factor = this._config.spikeCapFactor ?? ThermalController.DEFAULT_SPIKE_CAP_FACTOR;
        const capMs = Math.max(targetMs * factor, targetMs + 4);
        this._sampler.setFrameTimeCapMs?.(capMs);
    }

    /**
     * @en Stops the loop: unregisters the listener, stops the sampler, restores all actions and
     * clears the callbacks (zero-overhead when disabled).
     * @zh 停止循环：注销监听、停止采样、还原所有动作并清空回调（关闭后零开销）。
     */
    public disable (): void {
        if (!this._enabled) {
            return;
        }
        this._enabled = false;
        this._paused = false;
        director.off(DirectorEvent.AFTER_UPDATE, this._onAfterUpdate, this);
        this._sampler.stop();
        this._actionCb = null;
        this._tierChangeCb = null;
        this._pendingTierIndex = null;
        this.restore();
    }

    /**
     * @en Sets the downgrade trigger threshold (percent, 1~100). Illegal values (non-finite, <1 or
     * >100) silently fall back to 10 — the same contract as `enable({ triggerPercent })` and
     * `setAutoPolicy`, so the two entry points never disagree.
     * @zh 设置降档触发阈值（百分比，合法范围 1~100）。非法值（非有限、<1、>100）静默回落 10，
     * 与 `enable({ triggerPercent })`、`setAutoPolicy` 同一契约，避免两个入口行为不一致。
     */
    public setThreshold (percent: number): void {
        this._strategy.setThreshold(sanitizeTriggerPercent(percent) ?? 10);
    }

    // ==================== 档位 API（阶梯定义） ====================

    /**
     * @en Defines "base + downgrade ladder". The user array starts at index 1; index 0 is `base`.
     * Omitted `base` = snapshot the runtime state right now. The ladder is expanded (inheritance +
     * silent clamping, over-length truncation), and from now on it is the single
     * source of truth: the legacy two-axis setters are ignored. When the loop is already enabled,
     * the base tier is applied to the levers right away (it is the quality the user calls "normal").
     * @zh 定义"base + 降档阶梯"。用户数组从索引 1 开始，索引 0 是 `base`。省略 `base` =
     * 就地对当前运行时状态取快照。阶梯会被展开（继承 + 静默钳制，超长则截断），
     * 此后它是唯一事实来源：旧的两轴 setter 一律忽略。循环已启用时，base 会在设表当下
     * 立即应用到杠杆（它就是用户认为的"正常画质"）。
     */
    public setDowngradeLadder (tiers: ThermalTier[], opts?: ThermalLadderOptions): void {
        this._tierBase = resolveBase(opts, () => this._snapshotTier());
        this._userLadder = (Array.isArray(tiers) ? tiers : []).map((tier) => ({ ...tier }));
        const flat = validateLadder(this._userLadder, this._tierBase);
        this._setLadder(flat);
        this._setTierIndex(0);
        if (this._enabled) {
            this._applyTierSilently(0);
            this._sampler.reset();
        }
        this._notifyTierChange('restore');
    }

    /** @en The flattened ladder (index 0 = base). @zh 展开后的阶梯（索引 0 = base）。 */
    public getDowngradeLadder (): ThermalTier[] {
        return this._tierAction ? this._tierAction.getLadder() : [];
    }

    /**
     * @en Changes the base tier. Without an argument it re-snapshots the runtime state.
     * The current tier is re-applied against the new base when the loop is enabled; while
     * disabled it only updates the tables and the index (no engine writes, no notifications) —
     * `enable()` will apply the new base.
     * @zh 改基准档。不带参数 = 按当前运行时状态重新快照。循环已启用时当前档会按新 base 重新应用；
     * 未启用时只更新表与索引（不写引擎、不通知），由 `enable()` 负责落地。
     */
    public setBase (tier?: ThermalTier): void {
        this._tierBase = tier === undefined
            ? resolveBase(undefined, () => this._snapshotTier())
            : resolveBase({ base: tier }, () => this._snapshotTier());
        if (this._userLadder !== null) {
            this._setLadder(validateLadder(this._userLadder, this._tierBase));
        } else {
            this._rebuildLadder();
        }
        const ladder = this._tierAction ? this._tierAction.getLadder() : [];
        const maxIndex = Math.max(0, ladder.length - 1);
        const target = Math.min(Math.max(this._tierIndex, 0), maxIndex);
        this._setTierIndex(target);
        if (!this._enabled) {
            return;
        }
        if (!this._tierAction || ladder.length === 0) {
            this._notifyTierChange('restore');
            return;
        }
        const changes: TierApplyChange[] = [];
        this._tierAction.applyTier(target, { fields: this._allowedTierFields(), changes });
        for (const change of changes) {
            this._emitAction(
                change.to < change.from ? 'DOWN' : 'UP',
                change.lever,
                change.from,
                change.to,
                'manual',
                0,
                0,
            );
        }
        this._notifyTierChange('restore');
    }

    /** @en The current base tier (a copy). @zh 当前基准档（副本）。 */
    public getBase (): ThermalTier {
        return { ...this._tierBase };
    }

    /**
     * @en Requests a tier (0 = base). The request is only recorded here — it is applied once at the
     * end of the frame, so several calls in the same frame cost one render-target rebuild and the
     * last one wins (end-of-frame application). Same index as the current one **and** the levers
     * already sit on it = `true` without applying anything; same index but the levers drifted away
     * (e.g. an explicit base, or an external DRS change) is re-queued and applied.
     * Disabled while the engine runs in auto mode, and refused before `enable()` / after
     * `disable()` (no frame end to apply it on → warn once + `false`).
     * @zh 请求跳到某档（0 = base）。这里只记录目标 —— 帧末统一应用一次，同帧多次只付一次渲染目标
     * 重建的代价、最后一次说了算（帧末统一应用）。与当前索引相同**且杠杆已在该档** = 直接 `true`，
     * 不应用任何东西；索引相同但杠杆被改走（例如显式 base 或外部 DRS）会重新排队并应用。
     * 自动模式下禁用；`enable()` 之前 / `disable()` 之后拒绝（没有帧末可应用 → warn 一次 + `false`）。
     */
    public setTier (index: number): boolean {
        if (!this._enabled) {
            this._guard.warnOnce('setTier:not-enabled', '[Thermal] setTier() unavailable before enable() / after disable(); ignored');
            return false;
        }
        if (this._autoMode === true) {
            this._guard.warnOnce('setTier:auto', '[Thermal] setTier() disabled in auto mode (engine owns the FSM); call setAutoMode(false) first');
            return false;
        }
        const ladder = this._tierAction ? this._tierAction.getLadder() : [];
        const current = this._pendingTierIndex !== null ? this._pendingTierIndex : this._correctedTierIndex(false);
        const clamped = this._clampTierIndexTo(ladder.length, index);
        const tier = ladder[clamped];
        if (clamped === current && !(tier && this._tierNeedsLeverChange(tier))) {
            return true;
        }
        this._pendingTierIndex = clamped;
        return true;
    }

    /**
     * @en The current tier index (0 = base), corrected against the real lever state (read-only).
     * @zh 当前档位索引（0 = base），已按杠杆真实状态校正（只读）。
     */
    public getTier (): number {
        return this._correctedTierIndex(false);
    }

    /**
     * @en Registers the tier-change callback: (index, tier) after `setTier` / a step / `setBase`.
     * @zh 注册档位变化回调：`setTier` / 升降档 / `setBase` 生效后收到 (index, tier)。
     */
    public onTierChange (cb: (index: number, tier: ThermalTier) => void): void {
        this._tierChangeCb = cb;
    }

    /**
     * @en Resets the sampler, the strategy and all transient recovery state (used when switching
     * scenes). When the loop is running it also restarts the warm-up window.
     * @zh 重置采样器、策略和所有瞬态恢复状态（换场景用）。若循环正在运行，同时重新开始预热窗口。
     */
    public reset (): void {
        this._sampler.reset();
        this._strategy.reset();
        this._resetTransientState();
        if (this._enabled && !this._paused) {
            this._warmupUntil = this._timeSource() + this._warmupMs;
            this._lastEvaluateAt = this._timeSource();
        }
    }

    /**
     * @en Registers the action callback. Fires after every real down/up step (automatic or manual).
     * @zh 注册动作回调。每次真正发生降/升档（自动或手动）后触发。
     */
    public onAction (cb: (event: ThermalActionEvent) => void): void {
        this._actionCb = cb;
    }

    /**
     * @en Returns a snapshot of the current thermal state.
     * @zh 返回当前温控状态快照。
     */
    public getState (): ThermalState {
        return {
            frameRate: this._frameRateAction.getCurrent(),
            shadingScale: this._scaleAction ? this._scaleAction.getCurrent() : 1.0,
            scaleEnabled: this._scaleAction ? (this._scaleAction.isEnabled?.() ?? true) : false,
            enabled: this._enabled,
            paused: this._paused,
        };
    }

    /**
     * @en Returns the current shading scale tier.
     * @zh 返回当前分辨率档位。
     */
    public getShadingScale (): number {
        return this._scaleAction ? this._scaleAction.getCurrent() : 1.0;
    }

    /**
     * @en Restores all actions, makes the levers match `base` (index 0), resets the tier index to 0
     * and clears the sampler window. If the loop is still running, a new warm-up window starts.
     * @zh 还原所有动作、让杠杆等于 base（索引 0）、档位归零并清空采样窗口。
     * 若循环仍在运行，会重新开始预热窗口。
     */
    public restore (): void {
        this._frameRateAction.restore();
        this._scaleAction?.restore();
        this._fsr?.restore();
        this._applyTierSilently(0);
        this._setTierIndex(0);
        this._notifyTierChange('restore');
        this._resetTransientState();
        this._sampler.reset();
        if (this._enabled && !this._paused) {
            this._warmupUntil = this._timeSource() + this._warmupMs;
            this._lastEvaluateAt = this._timeSource();
        }
    }

    protected get _warmupMs (): number {
        return (this._config.warmupSeconds ?? 20) * 1000;
    }

    protected _emitAction (
        direction: ThermalActionDirection,
        lever: ThermalActionLever,
        from: number,
        to: number,
        reason: 'trigger' | 'recover' | 'manual',
        avgMs: number,
        targetMs: number,
    ): void {
        const event: ThermalActionEvent = {
            direction,
            lever,
            from,
            to,
            timestamp: this._timeSource(),
            avgMs: avgMs > 0 ? avgMs : undefined,
            targetMs: targetMs > 0 ? targetMs : undefined,
            reason,
        };
        if (this._actionCb) {
            this._actionCb(event);
        }
    }

    protected _resetTransientState (): void {
        this._pendingTierIndex = null;
    }

    public stepDown (): boolean {
        if (!this._enabled) {
            this._guard.warnOnce('stepDown:not-enabled', '[Thermal] stepDown() is unavailable before enable() / after disable(), ignored');
            return false;
        }
        if (this._autoMode === true) {
            this._guard.warnOnce('stepDown:auto', '[Thermal] stepDown() is disabled in auto mode; call setAutoMode(false) first');
            return false;
        }
        if (!this._executor) {
            this._guard.warnOnce('thermal-auto:missing', MSG_AUTO_MISSING);
            return false;
        }
        return this._executor.manualStepDown();
    }

    public stepUp (): boolean {
        if (!this._enabled) {
            this._guard.warnOnce('stepUp:not-enabled', '[Thermal] stepUp() is unavailable before enable() / after disable(), ignored');
            return false;
        }
        if (this._autoMode === true) {
            this._guard.warnOnce('stepUp:auto', '[Thermal] stepUp() disabled in auto mode (engine-owned probe/backoff); call setAutoMode(false)');
            return false;
        }
        if (!this._executor) {
            this._guard.warnOnce('thermal-auto:missing', MSG_AUTO_MISSING);
            return false;
        }
        return this._executor.manualStepUp();
    }

    private _pollFsr (): void {
        const pipeline: any = (director as any).root?.pipeline;
        const scale = pipeline?.shadingScale;
        if (typeof scale !== 'number' || !Number.isFinite(scale)) {
            return;
        }
        const stale = this._fsr?.needsResolve?.() ?? false;
        if (scale === this._lastSeenScale && !stale) {
            return;
        }
        this._lastSeenScale = scale;
        this._fsr?.apply(scale);
    }

    private _onAfterUpdate (): void {
        this._pollFsr();
        if (this._pendingTierIndex !== null) {
            this._flushPendingTier();
        }
        this._executor?.onAfterUpdate();
    }
}
