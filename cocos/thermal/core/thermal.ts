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

import { game } from '../../game';
import { warn as debugWarn } from '../../core/platform/debug';
import { ThermalController } from './thermal-controller';
import { DynamicResolutionFsrBinding } from './fsr-binding';
import { ConfigGuard, sanitizeConfig, sanitizeTriggerPercent } from './config-guard';
import { FrameRateAction } from './actions/frame-rate-action';
import { ScaleAction } from './actions/scale-action';
import { isFrameRateDivisor, largestFrameRateDivisorAtMost } from './actions/levels';
import { MultiCameraDrsGuard } from './multi-camera-drs-guard';
import type { Material } from '../../asset/assets/material';
import type {
    IThermalAction,
    ThermalActionEvent,
    ThermalAutoPolicy,
    ThermalConfig,
    ThermalLadderOptions,
    ThermalState,
    ThermalTier,
} from './types';

/** thermal-auto 注册的构造器：core 负责构建引擎杠杆，auto 只在其上加自动挡。 */
export interface ThermalAutoCreateArgs {
    config: ThermalConfig;
    fsr: DynamicResolutionFsrBinding;
    guard: ConfigGuard;
    /** 已构建好的两个引擎杠杆：core 拥有它们，auto 不再自己造。 */
    frameRateAction: IThermalAction;
    scaleAction: IThermalAction;
    /** 只读多相机 DRS 守卫（core 也用它，auto 只是转交）。 */
    drsGuard: MultiCameraDrsGuard;
    minFrameRate: number;
    minScale: number;
}

export interface ThermalAutoProvider {
    createController(args: ThermalAutoCreateArgs): ThermalController;
}

/** auto 模块被裁剪时，core 门面通过这些方法判断是否可用；不 import auto 的类型。 */
interface ThermalAutoApi {
    setAutoMode(enabled: boolean): void;
    getMode(): 'auto' | 'manual' | 'unset';
    isAutoMode(): boolean;
    setAutoPolicy(policy: ThermalAutoPolicy): void;
    setAutoUpgradeEnabled(enabled: boolean): void;
    isAutoUpgradeEnabled(): boolean;
    pause(): void;
    resume(): void;
}

let _autoProvider: ThermalAutoProvider | null = null;

export function registerThermalAutoProvider (provider: ThermalAutoProvider | null): void {
    _autoProvider = provider;
}

/**
 * @en User-facing facade of the thermal control module. It lazily builds a ThermalController
 * from the given config and delegates every call to it. A singleton instance is exported as thermal.
 * @zh 温控模块的用户门面。它按配置懒构建一个 ThermalController 并把所有调用委托过去。
 * 单例实例以 thermal 导出。
 *
 * 杠杆顺序（降档与升档刻意相反）：
 *   降档：按 `TIER_FIELDS` 顺序应用 —— 先降 frameRate 到地板，之后才降 shadingScale；
 *   升档：字段反向应用 —— 先回 shadingScale，分辨率回顶之后才回 frameRate。
 * 依据：一期实测「限帧下帧率不自由时，降分辨率换不到温度」，所以降档先锁帧、升档后回帧率。
 * 注意：引擎按两轴配置生成的阶梯每步只动一个字段；用户自写的阶梯允许一档改两项，
 * 那时按上面的顺序全部应用，而不是“一次只动一个杠杆”。
 */
export class Thermal {
    private _controller: ThermalController | null = null;
    private _config: ThermalConfig = {};
    private _actionCb: ((event: ThermalActionEvent) => void) | null = null;
    private _tierChangeCb: ((index: number, tier: ThermalTier, applied: ThermalTier) => void) | null = null;
    private _fsr: DynamicResolutionFsrBinding | null = null;
    private _guard = new ConfigGuard();
    private _pendingLadder: { tiers: ThermalTier[]; opts?: ThermalLadderOptions } | null = null;
    private _pendingBase: { tier?: ThermalTier } | null = null;
    private _autoMode: boolean | null = null;

    private _autoController (): ThermalAutoApi | null {
        if (!_autoProvider) {
            this._guard.warnOnce('auto:missing', '[Thermal] thermal-auto is not enabled; automatic mode is unavailable (manual levers still work)');
            return null;
        }
        return this._controller as unknown as ThermalAutoApi;
    }

    /**
     * @en Enables the thermal control. On first call it builds the sampler/strategy/actions from
     * the config and starts the loop. The config only takes effect on the first enable call;
     * to change parameters at runtime, use the setters such as setThreshold.
     * Passing a config to a later enable() cannot rebuild the controller, so it is ignored (and warned once).
     * @zh 启用温控。首次调用时按配置构建采样器/策略/动作并启动循环。config 只在首次 enable 生效；
     * 运行时改参数请用 setThreshold 等 setter。
     * 后续 enable(config) 无法重建控制器，config 会被忽略（只告警一次）。
     * FSR 跟随 shadingScale 的变化依赖 enable() 注册的 DirectorEvent.AFTER_UPDATE；
     * 未 enable() 时即使外部直接写 pipeline.shadingScale，也不会自动开启/关闭 FSR。
     */
    public enable (config?: ThermalConfig): void {
        this._config = { ...this._config, ...config };
        if (!this._controller) {
            this._controller = this._createController();
        } else if (config) {
            this._guard.warnOnce('config:ignored', '[Thermal] enable(config) only takes effect on the first call; the controller already exists, '
                + 'so this config was ignored. Use setThreshold / setScaleEnabled / setFsrEnabled for runtime changes.');
        }
        if (this._actionCb) {
            this._controller.onAction(this._actionCb);
        }
        if (this._tierChangeCb) {
            this._controller.onTierChange(this._tierChangeCb);
        }
        this._controller.enable();
        if (this._pendingLadder) {
            this._controller.setDowngradeLadder(this._pendingLadder.tiers, this._pendingLadder.opts);
            this._pendingLadder = null;
        }
        if (this._pendingBase) {
            this._controller.setBase(this._pendingBase.tier);
            this._pendingBase = null;
        }
        if (this._autoMode !== null) {
            const controller = this._autoController();
            controller?.setAutoMode(this._autoMode);
        }
    }

    /**
     * @en Disables the thermal control and restores everything.
     * @zh 关闭温控并还原一切。
     */
    public disable (): void {
        this._controller?.disable();
    }

    /**
     * @en Sets the downgrade trigger threshold (percent). Also written into the config, so calling
     * it before `enable()` takes effect.
     * @zh 设置降档触发阈值（百分比）。同时写进配置，`enable()` 之前的调用也生效。
     */
    public setThreshold (percent: number): void {
        // 与 enable({ triggerPercent }) / setAutoPolicy 同一契约：非法值静默回落 10，
        // 不能让"构造路径静默、setter 告警"两套行为并存。
        const sanitized = sanitizeTriggerPercent(percent) ?? 10;
        this._config.triggerPercent = sanitized;
        this._controller?.setThreshold(sanitized);
    }

    /**
     * @en Enables/disables the frame-rate lever at runtime. Disabling restores the original frame
     * rate and leaves only the scale lever active — used to isolate "resolution only" experiments.
     * @zh 运行时启用/禁用帧率杠杆。禁用时还原原帧率，只保留分辨率杠杆——
     * 用于单独衡量"只降分辨率"的效果。
     */
    public setFrameRateEnabled (enabled: boolean): void {
        // 写进配置：控制器还没建时（enable 之前）也要生效，否则面板上的开关会被静默丢弃
        this._config.enableFrameRate = enabled;
        this._controller?.setFrameRateEnabled(enabled);
    }

    public isFrameRateEnabled (): boolean {
        return this._controller?.isFrameRateEnabled() ?? true;
    }

    /**
     * @en Enables/disables the periodic recovery probe (auto upgrade) at runtime.
     * Written into config too, so calling it before enable() also takes effect.
     * @zh 运行时开关"自动试探升档"。同时写进配置，enable() 之前调用也生效。
     * 用途：同一套包跑「只降不升」/「降了会回升」两组对照。
     */
    public setAutoUpgradeEnabled (enabled: boolean): void {
        this._config.enableAutoUpgrade = enabled;
        const controller = this._autoController();
        controller?.setAutoUpgradeEnabled?.(enabled);
    }

    public isAutoUpgradeEnabled (): boolean {
        const controller = this._autoController();
        return controller?.isAutoUpgradeEnabled?.() ?? !!this._config.enableAutoUpgrade;
    }

    /**
     * @en Replaces the resolution tier ladder at runtime (developer dashboard / experiments).
     * Written into config so it also survives an enable() that happens later.
     * @zh 运行时替换分辨率档位梯度（两轴配置 / 运行时调参入口）。同时写入配置，enable() 之前调用也不丢。
     */
    public setScaleTiers (tiers: number[]): void {
        this._config.scaleTiers = (tiers || []).slice();
        this._controller?.setScaleTiers(this._config.scaleTiers);
    }

    /** 当前分辨率档位梯度（控制器未建时返回配置值） */
    public getScaleTiers (): number[] {
        const fromController = this._controller?.getScaleTiers();
        return (fromController && fromController.length) ? fromController : (this._config.scaleTiers || []).slice();
    }

    /** 当前帧率档位梯度 */
    public getFrameRateTiers (): number[] {
        const fromController = this._controller?.getFrameRateTiers();
        return (fromController && fromController.length) ? fromController : (this._config.frameRateTiers || []).slice();
    }

    /** 运行时替换帧率档位梯度（两轴配置 / 运行时调参入口） */
    public setFrameRateTiers (tiers: number[]): void {
        this._config.frameRateTiers = (tiers || []).slice();
        this._controller?.setFrameRateTiers(this._config.frameRateTiers);
    }

    // ==================== 档位 API（阶梯定义） ====================

    /**
     * @en Defines "base + downgrade ladder". Index 0 is `base`; the user array starts at index 1.
     * Omitted `base` = snapshot the runtime state now. Once called, the ladder is the single source of
     * truth: `setScaleTiers` / `setFrameRateTiers` are ignored afterwards.
     * @zh 定义"base + 降档阶梯"。索引 0 是 `base`，用户数组从索引 1 开始。省略 `base` = 就地对当前
     * 运行时状态取快照。一旦调用，阶梯就是唯一事实来源：之后再调 `setScaleTiers` /
     * `setFrameRateTiers` 都会被忽略。
     */
    public setDowngradeLadder (tiers: ThermalTier[], opts?: ThermalLadderOptions): void {
        if (!this._controller) {
            this._pendingLadder = { tiers: (tiers || []).map((tier) => ({ ...tier })), opts };
            return;
        }
        this._controller.setDowngradeLadder(tiers, opts);
    }

    /** @en The flattened ladder (index 0 = base). @zh 展开后的阶梯（索引 0 = base）。 */
    public getDowngradeLadder (): ThermalTier[] {
        return this._controller ? this._controller.getDowngradeLadder() : [];
    }

    /**
     * @en Changes the base tier; without an argument it re-snapshots the runtime state.
     * @zh 改基准档；不带参数表示按当前运行时状态重新快照。
     */
    public setBase (tier?: ThermalTier): void {
        if (!this._controller) {
            this._pendingBase = { tier };
            return;
        }
        this._controller.setBase(tier);
    }

    /** @en The current base tier. @zh 当前基准档。 */
    public getBase (): ThermalTier {
        return this._controller ? this._controller.getBase() : {};
    }

    /**
     * @en Requests a tier (0 = base). Applied once at the end of the frame (last call wins);
     * refused in auto mode, and refused before `enable()` (there is no frame end to apply it on).
     * @zh 请求跳到某档（0 = base）。帧末统一应用一次（最后一次说了算）；自动模式下拒绝，
     * `enable()` 之前也拒绝（还没有帧末可以去应用它）。
     */
    public setTier (index: number): boolean {
        if (!this._controller) {
            // 没有控制器就没有 AFTER_UPDATE，记下的目标永远不会被应用 —— 明确拒绝，别静默丢。
            this._guard.warnOnce(
                'setTier:before-enable',
                '[Thermal] setTier() is unavailable before enable() (no AFTER_UPDATE to apply it), ignored',
            );
            return false;
        }
        return this._controller.setTier(index);
    }

    /** @en The current tier index (0 = base). @zh 当前档位索引（0 = base）。 */
    public getTier (): number {
        return this._controller ? this._controller.getTier() : 0;
    }

    /**
     * @en Registers the tier-change callback (index, tier, applied). `tier` is the declared tier,
     * `applied` is what the levers actually landed on.
     * @zh 注册档位变化回调 (index, tier, applied)。`tier` 是声明档位，`applied` 是杠杆真实落点。
     */
    public onTierChange (cb: (index: number, tier: ThermalTier, applied: ThermalTier) => void): void {
        this._tierChangeCb = cb;
        this._controller?.onTierChange(cb);
    }

    /**
     * @en Turns the engine's automatic state machine on/off. Auto mode refuses `setTier` /
     * `stepDown` / `stepUp` with a warning (never implicitly switches to manual).
     * In a core-only build (thermal-auto trimmed) this API is unavailable: it warns once and
     * leaves the mode `'unset'` instead of remembering a value that cannot take effect.
     * @zh 开关引擎自动状态机。自动模式会拒绝 `setTier` / `stepDown` / `stepUp` 并告警
     * （绝不隐式切手动）。core-only 构建（thermal-auto 被裁剪）下本接口不可用：只告警一次，
     * 模式保持 `'unset'`，不会记住一个无法生效的值。
     */
    public setAutoMode (enabled: boolean): void {
        if (!_autoProvider) {
            this._guard.warnOnce('auto:missing', '[Thermal] thermal-auto is not enabled; automatic mode is unavailable (manual levers still work)');
            return;
        }
        this._autoMode = enabled;
        this._autoController()?.setAutoMode(enabled);
    }

    /**
     * @en Read-only mode: `'unset'` = `setAutoMode()` never called (automatic state machine runs and
     * the manual API is allowed), `'auto'` = explicitly automatic, `'manual'` = explicitly manual.
     * In a core-only build it is always `'unset'` (there is no automatic state machine to drive).
     * @zh 模式只读三态：`'unset'` = 从未调用过 `setAutoMode()`（自动状态机在跑且手动 API 可用），
     * `'auto'` = 显式自动，`'manual'` = 显式手动。core-only 构建下恒为 `'unset'`
     * （没有自动状态机可驱动）。
     */
    public getMode (): 'auto' | 'manual' | 'unset' {
        // core-only：没有自动状态机，三态恒为 unset，不因 setAutoMode 的调用而谎报 auto。
        if (!_autoProvider) {
            return 'unset';
        }
        const controller = this._autoController();
        if (controller) {
            return controller.getMode();
        }
        if (this._autoMode === null) {
            return 'unset';
        }
        return this._autoMode ? 'auto' : 'manual';
    }

    /**
     * @en Whether auto mode was explicitly enabled — === true, matching the guard used by
     * `setTier` / `stepDown` / `stepUp`. Use `getMode()` to tell the three states apart.
     * In a core-only build it is always false.
     * @zh 是否显式开启了自动模式 —— === true，与 `setTier` / `stepDown` / `stepUp` 的守卫一致。
     * 需要区分三态请用 `getMode()`。core-only 构建下恒为 false。
     */
    public isAutoMode (): boolean {
        if (!_autoProvider) {
            return false;
        }
        const controller = this._autoController();
        return controller ? controller.isAutoMode() : this._autoMode === true;
    }

    /**
     * @en Sets the auto-mode policy. Also written into the config so calling it before `enable()`
     * takes effect (the config is validated at construction).
     * @zh 设置自动模式参数。同时写进配置，`enable()` 之前调用也生效（配置在构造时校验）。
     */
    public setAutoPolicy (policy: ThermalAutoPolicy): void {
        this._config = { ...this._config, ...policy };
        const controller = this._autoController();
        controller?.setAutoPolicy(policy);
    }

    /**
     * @en Enables/disables the scale (shadingScale) lever at runtime. Disabling restores the
     * original scale and FSR state. The scale lever only affects 3D camera render targets; for
     * 2D/UI-heavy games keep it disabled and use the frame-rate lever only.
     * @zh 运行时启用/禁用 scale（shadingScale）杠杆。禁用时还原原缩放和 FSR 状态。
     * scale 杠杆只影响 3D 相机的渲染目标；2D/UI 重的游戏应保持关闭，只用帧率杠杆。
     */
    public setScaleEnabled (enabled: boolean): void {
        this._config.enableScale = enabled;
        this._controller?.setScaleEnabled(enabled);
    }

    /**
     * @en Enables/disables FSR independently of the scale lever. Disabling restores the camera's
     * original FSR settings. FSR only upscales the 3D render target; it cannot compensate UI.
     * This is a runtime override of the pipeline's FSR configuration, not a second FSR implementation.
     * @zh 独立于 scale 杠杆启用/禁用 FSR。禁用时还原相机原来的 FSR 设置。
     * FSR 只升采样 3D 渲染目标，不能补偿 UI。
     * 这是对管线 FSR 配置的运行时覆盖，不是第二份 FSR 实现。
     * FSR 跟随 shadingScale 的变化依赖 enable() 注册的 DirectorEvent.AFTER_UPDATE；
     * 未 enable() 时即使外部直接写 pipeline.shadingScale，也不会自动开启/关闭 FSR。
     */
    public setFsrEnabled (enabled: boolean): void {
        this._config.enableFsr = enabled;
        this._fsr?.setEnabled?.(enabled);
        if (enabled) {
            const scale = this.getShadingScale();
            this._fsr?.apply(scale > 0 ? scale : 1);
        }
    }

    public isFsrEnabled (): boolean {
        return this._fsr?.isEnabled?.() ?? false;
    }

    /**
     * @en Sets the FSR material used by the resolution action. Call it after loading
     * builtin-fsr.mtl if the material is loaded asynchronously. A null value clears it.
     * This is a runtime override of the pipeline's FSR configuration, not a second FSR implementation.
     * @zh 设置分辨率动作用的 FSR 材质。如果 builtin-fsr.mtl 是异步加载的，加载完成后调用；
     * 传 null 表示清空。
     * 这是对管线 FSR 配置的运行时覆盖，不是第二份 FSR 实现。
     */
    public setFsrMaterial (material: Material | null): void {
        this._config.fsrMaterial = material ?? undefined;
        this._fsr?.setMaterial(material);
    }

    public reset (): void {
        this._controller?.reset();
    }

    /**
     * @en Registers the action callback (direction, lever, from/to, level). Fires for automatic and
     * manual steps. A registration before enable() is kept and attached in enable().
     * @zh 注册动作回调（方向、杠杆、前后值、等级）。自动和手动升降档都会触发；enable() 之前注册
     * 也不会丢。
     */
    public onAction (cb: (event: ThermalActionEvent) => void): void {
        this._actionCb = cb;
        this._controller?.onAction(cb);
    }

    /**
     * @en Returns the current thermal state snapshot. Before enable() it returns a disabled snapshot
     * with zero tiers.
     * @zh 返回当前温控状态快照。enable() 之前返回 enabled=false、挡位为 0 的占位快照。
     */
    public getState (): ThermalState {
        return this._controller?.getState() ?? {
            frameRate: 0,
            shadingScale: 0,
            scaleEnabled: false,
            enabled: false,
            paused: false,
        };
    }

    /**
     * @en Returns the current shading scale tier (0 before enable()).
     * @zh 返回当前分辨率档位（enable() 之前为 0）。
     */
    public getShadingScale (): number {
        return this._controller?.getShadingScale() ?? 0;
    }

    public stepDown (): boolean {
        return this._controller?.stepDown() ?? false;
    }

    public stepUp (): boolean {
        return this._controller?.stepUp() ?? false;
    }

    public restore (): void {
        this._controller?.restore();
    }

    public pause (): void {
        const controller = this._autoController();
        controller?.pause();
    }

    public resume (): void {
        const controller = this._autoController();
        controller?.resume();
    }

    /**
     * @en Sanitizes `triggerPercent` (legal range 1~100). <= 0 would downgrade on every
     * evaluation and > 100 would never downgrade, so both fall back to the default 10 — silently.
     * The rule itself lives in config-guard, shared with `setAutoPolicy`.
     * @zh 校验 `triggerPercent`（合法范围 1~100）。<= 0 会每次评估都降档，> 100 等于永不降档，
     * 两种情况都静默回落默认值 10。规则本身在 config-guard 里，与 `setAutoPolicy` 共用。
     */
    private _sanitizeTriggerPercent (raw: number | undefined): number {
        return sanitizeTriggerPercent(raw) ?? 10;
    }

    /**
     * @en Resolves `minScale`. Not provided / non-finite / <= 0 count as "not provided" and fall
     * back to the default 0.7 (<= 0 would otherwise make a zero-pixel render target); values above 1
     * converge to 1 ("not lowering the resolution"); the rest are clamped into [0.3, 1].
     * @zh 解析 `minScale`。未提供 / 非有限 / <= 0 视为"没填"，回落默认 0.7（<= 0 否则会让渲染
     * 目标缩到 0 像素）；大于 1 收敛到 1（"不降分辨率"）；其余钳进 [0.3, 1]。
     */
    private static _sanitizeMinScale (raw: number | undefined): number {
        if (raw === undefined || !Number.isFinite(raw) || raw <= 0) {
            return 0.7;
        }
        return Math.min(1, Math.max(0.3, raw));
    }

    /**
     * @en Resolves `minFrameRate`. The floor must be an integer divisor of the ceiling
     * (`game.frameRate`, normalised to 60 when unlimited) — 45 on 60Hz would judder. An illegal
     * floor is rejected with a warning and replaced by the closest legal floor at most 30, instead
     * of being silently passed through and executed as a different rate.
     * @zh 解析 `minFrameRate`。地板必须是天花板（`game.frameRate`，不限帧时归一到 60）的整数分频 ——
     * 60Hz 下的 45 会 judder。非法地板会明确告警，并回退到"不超过 30 的最大合法值"，而不是静默透传、
     * 再被跑成别的帧率。
     */
    private static _sanitizeMinFrameRate (fps: number): number {
        // `game.frameRate` 的 getter 是 `string | number`（项目可能写 '60'），统一转成数字再判。
        const rawCeiling = Number(game.frameRate);
        const ceiling = Number.isFinite(rawCeiling) && rawCeiling > 0 ? rawCeiling : 60;
        if (isFrameRateDivisor(fps, ceiling)) {
            return fps;
        }
        const fallback = largestFrameRateDivisorAtMost(ceiling, 30);
        debugWarn(`[Thermal] minFrameRate=${fps} rejected: not an integer divisor of ${ceiling} (judder); using ${fallback}`);
        return fallback;
    }

    private _createController (): ThermalController {
        const config = this._config;
        const guard = this._guard;
        // 采样器/策略属于 auto 单元：core 只把净化后的参数写回 config，由 auto 自己构造。
        config.triggerPercent = this._sanitizeTriggerPercent(config.triggerPercent);
        const rawMinFps = config.minFrameRate;
        const requestedMinFps = Math.max(1, Math.floor(Number.isFinite(rawMinFps as number) ? rawMinFps as number : 30));
        const minFps = Thermal._sanitizeMinFrameRate(requestedMinFps);
        const minScale = Thermal._sanitizeMinScale(config.minScale);
        config.minScale = minScale;
        config.minFrameRate = minFps;
        sanitizeConfig(config);
        const fsr = new DynamicResolutionFsrBinding(config.fsrMaterial ?? null, config.fsrSharpness ?? 0.8);
        fsr.setEnabled?.(config.enableFsr !== false);
        this._fsr = fsr;
        // core 拥有两个引擎杠杆；auto 只在其上加自动挡，不再自己造 action（core-only 也能真正降档）。
        const drsGuard = new MultiCameraDrsGuard();
        const frameRateAction = new FrameRateAction(minFps, [60, 30]);
        const scaleAction = new ScaleAction(minScale, undefined, undefined, undefined);
        if (config.enableScale === false) {
            (scaleAction as { setEnabled?: (enabled: boolean) => void }).setEnabled?.(false);
        }
        (scaleAction as { setDownscaleGuard?: (guard: () => boolean) => void })
            .setDownscaleGuard?.((): boolean => drsGuard.allowsDownscale());
        let controller: ThermalController;
        if (_autoProvider) {
            controller = _autoProvider.createController({
                config,
                fsr,
                guard,
                frameRateAction,
                scaleAction,
                drsGuard,
                minFrameRate: minFps,
                minScale,
            });
        } else {
            controller = new ThermalController(
                config,
                null,
                null,
                frameRateAction,
                scaleAction,
                undefined,
                undefined,
                guard,
                fsr,
                drsGuard,
            );
        }
        if (config.enableFrameRate === false) {
            controller.setFrameRateEnabled(false);
        }
        if (Array.isArray(config.scaleTiers) && config.scaleTiers.length > 0) {
            (controller as any).setScaleTiers?.(config.scaleTiers);
        }
        if (Array.isArray(config.frameRateTiers) && config.frameRateTiers.length > 0) {
            (controller as any).setFrameRateTiers?.(config.frameRateTiers);
        }
        return controller;
    }
}

export const thermal = new Thermal();
