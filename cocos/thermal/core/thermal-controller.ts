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
import type { MultiCameraDrsGuard } from './multi-camera-drs-guard';
import type {
    FrameTimeSource,
    IFrameTimeSampler,
    IThermalAction,
    IFsrBinding,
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
/** scale 比较精度（1.0 是"原生分辨率"的哨兵值）。 */
const DRS_EPSILON = 1e-6;

/** 某些杠杆可选实现 getTiers（测试替身可能没有） */
type LeverWithTiers = IThermalAction & {
    getTiers?: () => number[];
    getLevels?: () => number[];
    getCeiling?: () => number;
    setTiers?: (tiers: number[], floor?: number, keepCurrent?: boolean) => void;
};
/** scale 动作带 `forceScale`（守卫抬回原生分辨率时用），测试替身可以不带。 */
type DrsScaleAction = IThermalAction & { forceScale?: (scale: number) => void };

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

/**
 * @en Hooks the automatic unit registers on the base controller: only the per-frame evaluation is
 * auto-specific now — the levers themselves live in core.
 * @zh 自动单元在基类控制器上注册的钩子：现在只有"每帧评估"是 auto 专属的 —— 杠杆本体已归 core。
 */
export interface ThermalExecutor {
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
    /** 采样器：只有自动模式需要它（auto 单元构造）；core-only 为 null。 */
    protected _sampler: IFrameTimeSampler | null;
    /** 判定策略：同样只有自动模式需要它；core-only 为 null。 */
    protected _strategy: IThermalStrategy | null;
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
    private _tierChangeCb: ((index: number, tier: ThermalTier, applied: ThermalTier) => void) | null = null;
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
    /** 最近一次自动判定的时间；仅在采样器存在（自动模式）时有意义。 */
    protected _lastEvaluateAt = -Infinity;
    /** 预热结束时间；Number.NEGATIVE_INFINITY = 没有预热（未启用或预热已结束）；仅在采样器存在时有意义。 */
    protected _warmupUntil = Number.NEGATIVE_INFINITY;
    protected _executor: ThermalExecutor | null = null;
    private _fsr: IFsrBinding | null = null;
    private _lastSeenScale = Number.NaN;
    /** 只读多相机 DRS 守卫；null = 不做守卫（测试替身） */
    private _drsGuard: MultiCameraDrsGuard | null = null;
    /** 当前是否被守卫拦下（分辨率不可降） */
    private _drsBlocked = false;
    /** 被守卫拦下那一刻的缩放值；解除时按它恢复（1.0 = 本来就没降，无需恢复） */
    private _drsBlockedScale = 1;
    private _drsAttached = false;

    /**
     * @param config - Thermal config (also carries the orchestration tunables).
     * @param sampler - Frame time sampler.
     * @param strategy - Thermal strategy (decision maker).
     * @param frameRateAction - Frame rate action (executed after the resolution action on downgrade).
     * @param scaleAction - Optional resolution action (executed first on downgrade when available).
     * @param readCurrentFps - Injectable current-frame-rate reader. Defaults to reading game.frameRate.
     * @param timeSource - Injectable timestamp source (used by tests). Defaults to performance.now.
     * @param guard - Injectable config guard.
     * @param fsr - FSR binding.
     * @param drsGuard - Read-only multi-camera DRS guard (core-only also needs it before lowering the scale).
     */
    constructor (
        config: ThermalConfig,
        sampler: IFrameTimeSampler | null,
        strategy: IThermalStrategy | null,
        frameRateAction: IThermalAction,
        scaleAction?: IThermalAction,
        readCurrentFps?: () => number,
        timeSource?: FrameTimeSource,
        guard?: ConfigGuard,
        fsr?: IFsrBinding,
        drsGuard?: MultiCameraDrsGuard,
    ) {
        this._config = config;
        this._sampler = sampler;
        this._strategy = strategy;
        this._frameRateAction = frameRateAction;
        this._scaleAction = scaleAction;
        this._drsGuard = drsGuard ?? null;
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
     * @en Enables/disables the scale lever at runtime. Disabling restores the original scale and
     * FSR state; the controller then uses the frame-rate lever only. The generated ladder drops the
     * resolution steps, because they are no longer reachable.
     * @zh 运行时启用/禁用 scale 杠杆。禁用时还原原缩放和 FSR，控制器只使用帧率杠杆；
     * 生成的阶梯会去掉分辨率台阶，因为它们已经走不到。
     */
    public setScaleEnabled (enabled: boolean): void {
        const action = this._scaleAction;
        const changed = !!action
            && typeof action.setEnabled === 'function'
            && (action.isEnabled?.() ?? true) !== enabled;
        action?.setEnabled?.(enabled);
        // 禁用会还原 scale：索引必须按杠杆实际状态重新对齐，否则会指向和实际不符的档。
        this._correctedTierIndex(true, 0);
        // 杠杆可用性变了 → 阶梯可描述的档位也变了（axes 阶梯才需要；user 阶梯原样保留）。
        this._rebuildLadder();
        // 杠杆启停会把 scale 推回原值：和 setTier/setBase 同一契约，显式改档要作废升档观察窗。
        // 值没变（重复调用）时不动窗，避免无意义地丢掉正在观察的升档证据。
        if (changed) {
            // 开关分辨率杠杆 = 显式改档：旧的拦截恢复值作废，否则重新打开时会被写回旧值。
            this._voidDrsRestore();
            this._onExplicitTierApply();
        }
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
        // 帧率启停是显式改档（禁用会把帧率还原成原值，等价于业务接管杠杆）：旧观察窗不再描述
        // 任何东西，作废并重排；否则探针到点会拿已恢复的帧率当"上次升档失败"的落点。
        this._onExplicitTierApply();
    }

    public isFrameRateEnabled (): boolean {
        return this._frameRateEnabled;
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
        // 两轴 setter 会把杠杆推回最高档：拦截恢复值对齐到新档位。
        this._syncDrsRestoreToTier();
        // 两轴 setter 也会把杠杆推回最高档：和 setTier/setBase 一样，显式改档要作废升档观察窗。
        this._onExplicitTierApply();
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
            this._setLadder(validateLadder(this._userLadder, this._tierBase, this._frameRateCeiling()));
            return;
        }
        // base 也是"正常画质"：自定义 base（如 20fps / 0.8）可能不在杠杆默认档位表里，
        // 先把它并进去，否则轴展开出来的 base 档一步走不到、会落到地板。
        const baseForSync: ThermalTier = {};
        if (this._frameRateEnabled) {
            baseForSync.frameRate = this._tierBase.frameRate;
        }
        if (this._scaleAction && this.isScaleEnabled()) {
            baseForSync.scale = this._tierBase.scale;
        }
        this._syncLeverTiers([baseForSync]);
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
     * @en The frame-rate lever's own ceiling (the engine's original rate), used as the single source
     * when deciding whether a declared frame rate is an integer divisor. `undefined` for a lever that
     * cannot report it (test doubles): `validateLadder()` then falls back to the declared base.
     * @zh 帧率杠杆自己的天花板（引擎原帧率），作为"声明值是否整数分频"的唯一判据来源。
     * 杠杆报不出来时（测试替身）返回 `undefined`，`validateLadder()` 才回落到声明的 base。
     */
    private _frameRateCeiling (): number | undefined {
        const getCeiling = (this._frameRateAction as LeverWithTiers).getCeiling;
        if (typeof getCeiling !== 'function') {
            return undefined;
        }
        const ceiling = getCeiling.call(this._frameRateAction);
        return Number.isFinite(ceiling) && ceiling > 0 ? ceiling : undefined;
    }

    /**
     * @en Copies the values declared by the user ladder into the levers' own tier tables, so
     * "declared value" and "executable value" become one table. The two-axis path has always done
     * this (it derives the ladder from the lever tables); the custom-ladder path used to install the
     * table and leave the levers untouched, which is why a tier declaring 45 / 0.8 was accepted and
     * then executed as 30 / 0.7.
     *
     * A field with several distinct values replaces the lever table. A field that only appears at
     * the base (a business-only ladder: every tier is `onApply`, the numbers are inherited) is
     * *merged* into the existing table instead — replacing it would delete the lever's own levels
     * (30fps, 0.85). Skipping the sync entirely left a legal base such as 20fps / 0.8 unreachable,
     * so it landed on the floor (15fps / 0.7) instead.
     * @zh 把用户阶梯里声明的取值写回杠杆自己的档位表，保证"声明值"和"可执行值"是同一张表。
     * 两轴路径一直这么做（阶梯由杠杆档位表反推）；自定义阶梯以前只装表、不动杠杆，所以声明
     * 45 / 0.8 的档位会被接受、然后按 30 / 0.7 执行。
     *
     * 某个字段有多个取值时整表替换；字段只出现在 base（纯业务阶梯：每一档都只有 `onApply`，
     * 数值靠继承）时改为"并进现有表"——整表替换会把杠杆自己的档位（30fps、0.85）删掉。旧实现
     * 遇到这种字段直接不同步，导致 20fps / 0.8 这种合法 base 走不到，落到地板 15fps / 0.7。
     */
    private _syncLeverTiers (ladder: ThermalTier[]): void {
        const collect = (field: ThermalTierField): number[] => {
            const values: number[] = [];
            for (const tier of ladder) {
                const value = tier[field];
                if (typeof value === 'number' && Number.isFinite(value) && values.indexOf(value) < 0) {
                    values.push(value);
                }
            }
            return values;
        };
        const sync = (action: IThermalAction | undefined, field: ThermalTierField, floor: number | undefined): void => {
            if (!action) {
                return;
            }
            const values = collect(field);
            if (values.length === 0) {
                return;
            }
            const lever = action as LeverWithTiers;
            if (values.length > 1) {
                lever.setTiers?.(values, floor, true);
                return;
            }
            // 只有 base 一个取值：已经可达就什么都不做；否则并进现有档位表，不整表替换。
            const only = values[0];
            const levels = lever.getLevels?.() ?? [];
            if (levels.some((level) => Math.abs(level - only) <= 1e-6)) {
                return;
            }
            const current = lever.getTiers?.() ?? [];
            if (current.length === 0) {
                return;   // 测试替身没有档位表：保持旧行为
            }
            lever.setTiers?.(current.concat(only), floor, true);
        };
        sync(this._frameRateAction, 'frameRate', this._config.minFrameRate);
        sync(this._scaleAction, 'scale', this._config.minScale);
    }

    /**
     * @en Set-time reachability check for the residual case the one-table sync cannot fix: a value
     * below the lever floor (the lever excludes it from its level table), so it will land on a
     * different level at downgrade time. Warns once per tier + field + declared value, at the moment
     * the ladder is set, instead of leaving the only hint to a mid-downgrade `unreachable` warning.
     * The declared value is part of the key on purpose: re-setting the same table must stay silent,
     * while replacing it with another unreachable value at the same index must warn again.
     * @zh 设表期可达性体检，覆盖一张表也修不了的残余情况：取值低于杠杆地板（杠杆把它排除在档位表外），
     * 降档时只能落在别的档位上。按"档位 + 字段 + 声明值"告警一次，在设表那一刻就暴露，而不是
     * 等降档跑到一半才来一条 `unreachable`。声明值刻意进 key：同一张表重复设保持安静，换表后同一
     * 索引上另一个仍不可达的值必须再告警。
     */
    private _checkLadderReachable (ladder: ThermalTier[]): void {
        const levelsOf = (action: IThermalAction | undefined): number[] | undefined => {
            const getLevels = (action as LeverWithTiers | undefined)?.getLevels;
            return typeof getLevels === 'function' ? getLevels.call(action) : undefined;
        };
        const frameLevels = levelsOf(this._frameRateAction);
        const scaleLevels = levelsOf(this._scaleAction);
        const reachable = (levels: number[] | undefined, value: number): boolean => {
            if (!levels) {
                return true;   // 测试替身没有档位表：不检查，别误报
            }
            return levels.some((level) => Math.abs(level - value) <= 1e-6);
        };
        for (let index = 0; index < ladder.length; index++) {
            const tier = ladder[index];
            if (typeof tier.frameRate === 'number' && !reachable(frameLevels, tier.frameRate)) {
                this._guard.warnOnce(
                    `reachable:${index}:frameRate:${tier.frameRate}`,
                    `[Thermal] tier ${index} frameRate=${tier.frameRate} is not an executable level `
                    + `(floor ${this._config.minFrameRate ?? 'default'}); it will land on a different level`,
                );
            }
            if (typeof tier.scale === 'number' && !reachable(scaleLevels, tier.scale)) {
                this._guard.warnOnce(
                    `reachable:${index}:scale:${tier.scale}`,
                    `[Thermal] tier ${index} scale=${tier.scale} is not an executable level `
                    + `(floor ${this._config.minScale ?? 'default'}); it will land on a different level`,
                );
            }
        }
    }

    /** @en What the levers actually landed on (reported next to the declared tier). @zh 杠杆的真实落点（与声明档位一起上报）。 */
    private _appliedTier (): ThermalTier {
        const applied: ThermalTier = {
            frameRate: this._frameRateAction.getCurrent(),
        };
        if (this._scaleAction) {
            applied.scale = this._scaleAction.getCurrent();
        }
        return applied;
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
    protected _notifyTierChange (reason: ThermalTierChangeReason = 'auto', allowDisabledBaseApply = false): void {
        // `previous` 取"上一次通知过的索引"而不是 `_tierIndex` 的历史值：切档过程中
        // `_correctedTierIndex()` 可能再改一次索引，用后者会把 previous 记成中间值。
        const previous = this._notifiedTierIndex;
        this._notifiedTierIndex = this._tierIndex;
        const notifiedIndex = this._tierIndex;
        const tier = this._tierAction ? this._tierAction.getTier(notifiedIndex) : null;
        // 声明值（tier）与真实落点（applied）一起给：两者不一致时业务能当场发现，
        // 而不是只拿到"配置里写的那个数"。
        const applied = this._appliedTier();
        if (this._tierChangeCb) {
            this._tierChangeCb(notifiedIndex, tier || {}, applied);
        }
        // 用户回调可能 disable() / restore() / setTier() / 换表：此时旧档的 onApply 不能再执行，
        // 否则业务画质会被重新调低（disable 已经把画质还原到 base 了）。
        // 例外：disable() 自己那次「回 base」——关闭时 `_enabled` 已经是 false，而基准档的
        // onApply 正是业务侧唯一能把画质还原回来的地方，必须放行（只有 disable 会传 true，
        // 且只放行 base 档，旧档仍然一个都不跑）。
        if (!this._enabled && !(allowDisabledBaseApply && notifiedIndex === 0)) {
            return;
        }
        if (this._tierIndex !== notifiedIndex) {
            return;
        }
        if (this._tierAction && tier) {
            // getTier() 返回副本，不能比对象引用；按档位的有效字段与回调比较。
            const currentTier = this._tierAction.getTier(this._tierIndex);
            if (!currentTier
                || currentTier.frameRate !== tier.frameRate
                || currentTier.scale !== tier.scale
                || currentTier.onApply !== tier.onApply) {
                return;
            }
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
                applied,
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
     * (end-of-frame application). A tier that needs a lever change but is blocked by a filter/guard
     * leaves the index alone; a business tier (only `onApply`) still advances and notifies.
     * @zh 应用 `setTier()` 请求的档位 —— 每帧最多一次、在帧末，同帧多次调用只付一次渲染目标重建的
     * 代价（帧末统一应用）。该动杠杆却被过滤/守卫挡住的档原地不动；业务档位（只写 `onApply`）
     * 照常推进索引并触发回调。
     */
    protected _flushPendingTier (): void {
        const target = this._pendingTierIndex;
        this._pendingTierIndex = null;
        if (target === null) {
            return;
        }
        if (!this._tierAction) {
            return;
        }
        const ladder = this._tierAction.getLadder();
        const safeTarget = clampTierIndex(ladder.length, target);
        if (safeTarget !== target) {
            return;
        }
        const targetTier = this._tierAction.getTier(safeTarget);
        if (!targetTier) {
            return;
        }
        // 与 _stepDownByLadder / _stepUpByLadder 同一判断：先分清"这一档本来就不动杠杆
        // （业务档位 / 空档）"和"这一档该动杠杆、但被过滤或守卫挡住"。
        const needsLever = this._tierNeedsLeverChange(targetTier);
        const fields = this._allowedTierFields();
        const changes: TierApplyChange[] = [];
        if (fields.length > 0) {
            this._tierAction.applyTier(safeTarget, { fields, changes });
        }
        // 被过滤/守卫挡住才原地不动；业务档位照常往下推进索引并触发 onApply，
        // 否则 setTier() 会停在这种档位上（stepDown/stepUp 早已支持，两者必须一致）。
        if (changes.length === 0 && needsLever) {
            return;
        }
        this._sampler?.reset();
        this._setTierIndex(safeTarget);
        // 校正时机：applyTier 之后核对一次（杠杆可能因地板/禁用没走满）。
        this._correctedTierIndex(true);
        // 显式改档：拦截恢复值对齐到新档位，解除拦截时不许覆盖这次选择。
        this._syncDrsRestoreToTier();
        // 业务/用户显式改档：自动单元在这里作废"升档观察窗"，否则那张旧窗的口径
        // （升档后到点判成败）会被套到业务刚选的档位上，观察期一到再降一档。
        this._onExplicitTierApply();
        // 回到 base 用 'restore'（契约里 restore() / disable() / setTier(0) 同一类），其余是手动改档。
        this._notifyTierChange(safeTarget === 0 ? 'restore' : 'manual');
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
        if (this._sampler) {
            this._sampler.start();
            this._syncFrameTimeCap(1000 / defaultReadCurrentFps());
        }
        this._warmupUntil = this._timeSource() + this._warmupMs;
        this._lastEvaluateAt = -Infinity;
        // 校正时机：场景切换/外部改过画质后，索引按杠杆真实状态对齐。
        this._correctedTierIndex(true);
        this._applyTierSilently(this._tierIndex);
        director.on(DirectorEvent.AFTER_UPDATE, this._onAfterUpdate, this);
        // 只读多相机守卫：core 也会降分辨率，所以守卫必须跟着进 core（否则 core-only 会踩清屏）。
        if (this._drsGuard && this._scaleAction && !this._drsAttached) {
            director.on(DirectorEvent.BEFORE_RENDER, this._onDrsBeforeRender, this);
            this._drsAttached = true;
        }
    }

    /**
     * 把单帧钳制上限同步给采样器：上限 = 当前帧时间预算 × 有效倍数。
     * 有效倍数取 config.spikeCapFactor，缺省 3；0 / 负数已在配置校验里钳到 1。
     * 采样器可以不实现该方法（自定义采样器），缺省时不做钳制；没有采样器（core-only）时什么都不做。
     */
    protected _syncFrameTimeCap (targetMs: number): void {
        if (targetMs <= 0) {
            return;
        }
        const factor = this._config.spikeCapFactor ?? ThermalController.DEFAULT_SPIKE_CAP_FACTOR;
        const trigger = (this._config.triggerPercent ?? 10) / 100;
        const triggerLine = targetMs * (1 + trigger);
        // 钳制是为了"别被一次 GC 长帧拉爆"，不是"不许超过触发线"——必须留出判定余量。
        // 否则 factor=1、target=33.3ms、trigger=20% 时 cap=37.3ms < 触发线 40ms，
        // 样本永远被压在触发线下，自动模式永远不降档。
        const capMs = Math.max(targetMs * factor, targetMs + 4, triggerLine + 1);
        this._sampler?.setFrameTimeCapMs?.(capMs);
    }

    /**
     * @en Stops the loop: unregisters the listener, stops the sampler, restores all actions —
     * including the base tier's `onApply`, so the business side goes back to base as well — and
     * clears the callbacks (zero-overhead when disabled).
     * @zh 停止循环：注销监听、停止采样、还原所有动作（**包括 base 档的 `onApply`**，业务侧也回到
     * base）并清空回调（关闭后零开销）。
     */
    public disable (): void {
        if (this._drsAttached) {
            director.off(DirectorEvent.BEFORE_RENDER, this._onDrsBeforeRender, this);
            this._drsAttached = false;
        }
        this._drsBlocked = false;
        this._drsBlockedScale = 1;
        if (!this._enabled) {
            return;
        }
        this._enabled = false;
        this._paused = false;
        director.off(DirectorEvent.AFTER_UPDATE, this._onAfterUpdate, this);
        this._sampler?.stop();
        this._actionCb = null;
        this._tierChangeCb = null;
        this._pendingTierIndex = null;
        // 关闭时也要把业务侧还原到 base：此时 `_enabled` 已是 false，必须显式放行 base 档的
        // onApply（`_restore(true)`），否则引擎回 base、业务还停在低档，之后再 enable() 也补不回来。
        this._restore(true);
    }

    /**
     * @en Sets the downgrade trigger threshold (percent, 1~100). Illegal values (non-finite, <1 or
     * >100) silently fall back to 10 — the same contract as `enable({ triggerPercent })` and
     * `setAutoPolicy`, so the two entry points never disagree.
     * @zh 设置降档触发阈值（百分比，合法范围 1~100）。非法值（非有限、<1、>100）静默回落 10，
     * 与 `enable({ triggerPercent })`、`setAutoPolicy` 同一契约，避免两个入口行为不一致。
     */
    public setThreshold (percent: number): void {
        const sanitized = sanitizeTriggerPercent(percent) ?? 10;
        // core-only 没有策略：值仍要写回配置，之后 auto 构造策略时才能拿到净化后的触发线。
        this._config.triggerPercent = sanitized;
        this._strategy?.setThreshold(sanitized);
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
        // 换表后旧表的档位索引没有意义；同帧的 setTier() 请求必须丢弃，
        // 否则帧末 flush 会按旧请求把索引推到新表里不存在的档位。
        this._pendingTierIndex = null;
        this._tierBase = resolveBase(opts, () => this._snapshotTier());
        this._userLadder = (Array.isArray(tiers) ? tiers : []).map((tier) => ({ ...tier }));
        const flat = validateLadder(this._userLadder, this._tierBase, this._frameRateCeiling());
        // 一张表：先把阶梯声明的取值装进杠杆，再装阶梯。否则阶梯说 0.8、杠杆只认 0.85/0.7，
        // 就会重演"声明 45/0.8、实跑 30/0.7、回调报 45/0.8"。
        this._syncLeverTiers(flat);
        this._checkLadderReachable(flat);
        this._setLadder(flat);
        this._setTierIndex(0);
        // 换表 = 显式改档：拦截恢复值对齐到新 base。
        this._syncDrsRestoreToTier();
        if (this._enabled) {
            this._applyTierSilently(0);
            this._sampler?.reset();
        }
        // 换表 = 显式改档：旧表的升档观察窗（若 auto 正开着）不能再结算到新表上。
        this._onExplicitTierApply();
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
        // 改 base 会重新展开阶梯（表和索引都变了），同帧挂着的 setTier() 请求对新表没有意义 ——
        // 与 setDowngradeLadder() 对齐，直接作废，免得帧末又把旧目标落盘覆盖这次 setBase。
        this._pendingTierIndex = null;
        this._tierBase = tier === undefined
            ? resolveBase(undefined, () => this._snapshotTier())
            : resolveBase({ base: tier }, () => this._snapshotTier());
        if (this._userLadder !== null) {
            const flat = validateLadder(this._userLadder, this._tierBase, this._frameRateCeiling());
            // base 变了也要重新同步：base 本身也是阶梯索引 0 的一档，它必须可执行。
            this._syncLeverTiers(flat);
            this._checkLadderReachable(flat);
            this._setLadder(flat);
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
        // 改 base = 显式改档：拦截恢复值对齐到当前档位。
        this._syncDrsRestoreToTier();
        // 改 base = 显式改档：旧 base 打开的观察窗不再成立。
        this._onExplicitTierApply();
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
            // 守卫拦下时缩放被强制抬到 1.0，校正后的索引可能已经"看起来"等于目标档。
            // 这次显式改档仍要落地索引并同步拦截恢复值，否则解除拦截时会把旧缩放写回来。
            if (this._drsBlocked && clamped !== this._tierIndex) {
                this._setTierIndex(clamped);
                this._syncDrsRestoreToTier();
            }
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
     * @en Registers the tier-change callback: (index, tier, applied) after `setTier` / a step /
     * `setBase`. `tier` is the declared tier, `applied` is what the levers actually landed on; the
     * two differ only when a declared value is unreachable (below the floor or a disabled lever).
     * @zh 注册档位变化回调：`setTier` / 升降档 / `setBase` 生效后收到 (index, tier, applied)。
     * `tier` 是声明档位，`applied` 是杠杆真实落点；只有声明值不可达（低于地板或杠杆被禁用）时两者才不同。
     */
    public onTierChange (cb: (index: number, tier: ThermalTier, applied: ThermalTier) => void): void {
        this._tierChangeCb = cb;
    }

    /**
     * @en Resets the sampler, the strategy and all transient recovery state (used when switching
     * scenes). When the loop is running it also restarts the warm-up window.
     * @zh 重置采样器、策略和所有瞬态恢复状态（换场景用）。若循环正在运行，同时重新开始预热窗口。
     */
    public reset (): void {
        this._sampler?.reset();
        this._strategy?.reset();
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
     * The base tier's `onApply` runs only while the loop is enabled; `disable()` uses the internal
     * `_restore(true)` because it must restore the business side after flipping `_enabled` off.
     * @zh 还原所有动作、让杠杆等于 base（索引 0）、档位归零并清空采样窗口。
     * 若循环仍在运行，会重新开始预热窗口。base 档的 `onApply` 只在启用状态下执行；
     * `disable()` 走内部 `_restore(true)`，因为它必须在关掉 `_enabled` 之后仍还原业务侧。
     */
    public restore (): void {
        this._restore(false);
    }

    /**
     * @en The actual restore. `allowDisabledBaseApply` is only for `disable()`: it flips `_enabled`
     * before restoring, so without this exception the base tier's `onApply` (the only hook that can
     * undo a business downgrade such as "shadows off") would be gated out — the engine would sit on
     * base while the business kept the low tier's look.
     * @zh 真正的还原逻辑。`allowDisabledBaseApply` 只给 `disable()` 用：它先把 `_enabled` 置 false
     * 再还原，若没有这个例外，基准档的 `onApply`（业务侧唯一能撤销「关阴影」这类降级的钩子）会被
     * 守卫拦掉，结果就是引擎停在 base、业务还留着低档的样子。
     */
    private _restore (allowDisabledBaseApply: boolean): void {
        this._frameRateAction.restore();
        this._scaleAction?.restore();
        this._fsr?.restore();
        this._applyTierSilently(0);
        this._setTierIndex(0);
        this._notifyTierChange('restore', allowDisabledBaseApply);
        this._resetTransientState();
        this._sampler?.reset();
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

    /**
     * @en Drops the scale value captured when the DRS guard engaged. An explicit tier change
     * (`setTier` / `setBase` / `setDowngradeLadder` / the two-axis setters) or toggling the scale
     * lever means the app owns the scale from now on; restoring the pre-block value on release
     * would overwrite that choice (e.g. `setTier(0)` back to native, then the guard quietly writes
     * 0.7 back while `getTier()` still reports 0).
     * @zh 作废 DRS 守卫拦下时记下的恢复值。显式改档（`setTier` / `setBase` /
     * `setDowngradeLadder` / 两轴 setter）或开关分辨率杠杆之后，缩放归业务所有；解除拦截时再
     * 写回旧值就会覆盖业务刚选的档位（例如 `setTier(0)` 回原生分辨率，守卫却把 0.7 写回去，
     * 而 `getTier()` 还显示 0）。
     */
    private _voidDrsRestore (): void {
        // 1 = "没有要恢复的值"（1.0 本来就是原生分辨率，不需要写）。
        this._drsBlockedScale = 1;
    }

    /**
     * @en Re-targets the DRS restore value at the tier the ladder now points to. While the guard is
     * engaged the index still moves (frame-rate-only steps, explicit tier changes), so releasing the
     * guard must restore the *new* tier's scale, not the one captured before the block.
     * @zh 把 DRS 恢复值对齐到当前档位。拦截期间索引仍可能前进（只改帧率的步进、显式改档），
     * 解除拦截时要恢复的是"新档位的缩放"，而不是拦下那一刻的旧值。
     */
    private _syncDrsRestoreToTier (): void {
        if (!this._drsBlocked || !this._tierAction) {
            return;
        }
        const tier = this._tierAction.getTier(this._tierIndex);
        this._drsBlockedScale = tier && typeof tier.scale === 'number' ? tier.scale : 1;
    }

    protected _resetTransientState (): void {
        this._pendingTierIndex = null;
        this._drsBlocked = false;
        this._drsBlockedScale = 1;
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
        return this._doStepDown(0, 0, this._timeSource(), true);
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
        return this._doStepUp(0, 0, this._timeSource(), true);
    }

    /**
     * @en Hook: performs one downgrade step. The base implementation is a plain ladder advance;
     * the auto unit overrides it to settle its probe window first (and then calls the base step).
     * @zh 钩子：执行一次降档。基类是普通阶梯推进；auto 单元覆写它先结算试探窗口，再走基类推进。
     */
    protected _doStepDown (preAvgMs: number, targetMs: number, now: number, force: boolean): boolean {
        return this._stepDownByLadder(force, preAvgMs, targetMs);
    }

    /** @en Hook: performs one upgrade step. @zh 钩子：执行一次升档。 */
    protected _doStepUp (preAvgMs: number, targetMs: number, now: number, force: boolean): boolean {
        return this._stepUpByLadder(force, preAvgMs, targetMs, now);
    }

    /**
     * @en The fields an up-step may apply. Base: every enabled lever. The auto unit overrides this
     * to honour its per-lever backoff windows.
     * @zh 升档允许应用的字段。基类：所有启用的杠杆。auto 单元覆写它来遵守逐杠杆的退避窗口。
     */
    protected _upTierFields (force: boolean, now: number): ThermalTierField[] {
        const fields: ThermalTierField[] = [];
        if (this._frameRateEnabled) {
            fields.push('frameRate');
        }
        if (this._scaleAction && this.isScaleEnabled()) {
            fields.push('scale');
        }
        fields.reverse();
        return fields;
    }

    /**
     * @en Hook called right after a tier advanced, before the tier-change notification and the
     * per-lever events. The auto unit records its probe window here, which keeps the event order
     * identical to the previous auto-only implementation.
     * @zh 档位推进之后、档位变更通知与逐杠杆事件之前的钩子。auto 单元在这里记录试探窗口，
     * 从而保持与之前 auto-only 实现完全一致的事件顺序。
     */
    protected _onTierAdvanced (direction: ThermalActionDirection, changes: TierApplyChange[], now: number): void {
        // base controller records nothing
    }

    /**
     * @en Hook called when the app *explicitly* drove the tier (`setTier()` flush, `setDowngradeLadder()`,
     * `setBase()`), right after the levers were applied and before `onTierChange` / `onApply`. The auto
     * unit voids its upgrade-observation window here: that window's evidence ("did the automatic
     * upgrade hold?") stops describing anything once the app picks a tier itself. The base controller
     * records nothing.
     * @zh 业务/用户**显式**驱动档位时（`setTier()` 落盘、`setDowngradeLadder()`、`setBase()`）的钩子，
     * 在杠杆已应用之后、`onTierChange` / `onApply` 之前触发。auto 单元在这里作废升档观察窗：
     * 一旦业务自己选了档位，那张窗的证据（"自动升档撑住了吗"）就不再描述任何东西。基类不记录。
     */
    protected _onExplicitTierApply (): void {
        // base controller records nothing
    }

    /**
     * @en Downgrade driven by the ladder: applyTier(index + 1) applied as a whole tier, so a tier
     * that changes several fields changes all of them (in `TIER_FIELDS` order: frame rate, then
     * resolution). A failed advance is a plain `false`; there is no per-lever fallback.
     * @zh 由阶梯驱动的降档：applyTier(index + 1) 整档应用，所以"一档改多项"会全部应用
     * （按 `TIER_FIELDS` 顺序：先帧率、再分辨率）。推进失败就是普通的 `false`，没有逐杠杆兜底。
     */
    protected _stepDownByLadder (force: boolean, preAvgMs: number, targetMs: number): boolean {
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
        this._sampler?.reset();
        this._setTierIndex(target);
        // 校正时机之三：applyTier 之后核对一次（杠杆可能因地板/禁用没走满）。
        this._correctedTierIndex(true);
        // 步进也是显式改档：拦截恢复值对齐到新档位（拦截期间可能只应用了帧率）。
        this._syncDrsRestoreToTier();
        this._onTierAdvanced('DOWN', changes, this._timeSource());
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
    protected _stepUpByLadder (force: boolean, preAvgMs: number, targetMs: number, now: number): boolean {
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
        const changes: TierApplyChange[] = [];
        tierAction.applyTier(target, { fields: this._upTierFields(force, now), changes });
        // 同降档：被过滤挡住才返回 false；业务档位/空档照常推进索引。
        if (changes.length === 0 && this._tierNeedsLeverChange(ladder[target])) {
            return false;
        }
        this._sampler?.reset();
        this._setTierIndex(target);
        // applyTier 之后核对一次（杠杆可能因地板/禁用没走满）。
        this._correctedTierIndex(true);
        // 步进也是显式改档：拦截恢复值对齐到新档位。
        this._syncDrsRestoreToTier();
        this._onTierAdvanced('UP', changes, now);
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
