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

import type { Material } from '../../asset/assets/material';

/**
 * @en One tier of the downgrade ladder: "what this tier looks like". A missing field inherits the
 * previous tier (the first tier inherits `base`), so a ladder can be written incrementally.
 * The current implementation only has these two fields — FSR is decided by the engine from `scale` and is NOT a tier
 * field.
 * @zh 降档阶梯的一档：「这一档长什么样」。没写的字段沿用上一档（第一档沿用 `base`），
 * 所以阶梯可以只写增量。当前只有这两个字段 —— FSR 由引擎按 `scale` 自动决定、不是档位字段。
 */
export interface ThermalTier {
    /** @en Target frame rate, e.g. 60 / 30 / 20. @zh 目标帧率，如 60 / 30 / 20。 */
    frameRate?: number;
    /** @en Rendering-resolution multiplier, e.g. 1.00 / 0.85 / 0.70. @zh 渲染分辨率倍率，如 1.00 / 0.85 / 0.70。 */
    scale?: number;
    /**
     * @en Called when this tier is entered. Treat it as "make the world look like this tier",
     * not "switch from the previous tier": it must be idempotent, because it also runs when
     * upgrading back through this tier. The engine's own fields (`frameRate` / `scale`) are already
     * applied by the time it runs. Do not write `shadingScale` / `frameRate` here — that
     * desynchronises the tier index from the real state; observe via `ctx` and let the ladder drive
     * the engine. Not inherited: each tier owns its own callback, omitting it means "this tier has
     * nothing to do", not "reuse the previous one".
     * @zh 进入这一档时调用。语义是「把世界设成本档该有的样子」，不是「从上一档切过来」——
     * 必须幂等，因为升档穿过这一档时会再跑一次。执行时引擎自己的字段（`frameRate` / `scale`）
     * 已经改完。不要在这里写 `shadingScale` / `frameRate`——那会让档位索引和真实状态脱节；
     * 用 `ctx` 观察，由阶梯驱动引擎。不继承：每档只属于自己，省略表示「这一档不用做事」，
     * 而不是沿用上一档。
     */
    onApply?: (ctx: ThermalTierApplyContext) => void;
}

/**
 * @en Why the tier changed.
 * @zh 档位变化的原因。
 */
export type ThermalTierChangeReason =
    /** @en The auto loop stepped down / up on its own. @zh 自动循环自己降档或升档。 */
    | 'auto'
    /** @en `setTier()` / `stepDown()` / `stepUp()` called by the user. @zh 用户调用 `setTier()` / `stepDown()` / `stepUp()`。 */
    | 'manual'
    /** @en `restore()` / `disable()` / `setTier(0)` went back to base. @zh `restore()` / `disable()` / `setTier(0)` 回到 base。 */
    | 'restore';

/**
 * @en Context passed to `ThermalTier.onApply`.
 * @zh 传给 `ThermalTier.onApply` 的上下文。
 */
export interface ThermalTierApplyContext {
    /** @en The tier being entered. @zh 正在进入的档位索引。 */
    readonly index: number;
    /** @en The tier that was active before (may equal `index` on a re-apply). @zh 变化前的档位索引（重复应用时可能与 `index` 相同）。 */
    readonly previous: number;
    /** @en The tier object itself, already expanded with inherited fields. @zh 这一档的对象本身（已按继承规则展开）。 */
    readonly tier: Readonly<ThermalTier>;
    /**
     * @en What the levers actually landed on. Equals `tier` for a reachable tier; differs only when
     * a declared value is unreachable (below the floor, or its lever is disabled).
     * @zh 杠杆的真实落点。可达档位上与 `tier` 相同；只有声明值不可达（低于地板，或对应杠杆被禁用）时才不同。
     */
    readonly applied: Readonly<ThermalTier>;
    /** @en Why the change happened. @zh 变化原因。 */
    readonly reason: ThermalTierChangeReason;
}

/**
 * @en Options of the downgrade ladder. `base` omitted = snapshot the current runtime state
 * (`game.frameRate` / the pipeline shading scale) at the moment the ladder is set.
 * @zh 降档阶梯的选项。省略 `base` = 在设表那一刻对当前运行时状态取快照
 * （`game.frameRate` / 管线的 shadingScale）。
 */
export interface ThermalLadderOptions {
    /**
     * @en The "normal quality" the user believes the device should run at. `restore()` / `disable()`
     * / setTier(0) all go back here — there is no "factory default" notion.
     * @zh 用户认为的「正常画质」。`restore()` / `disable()` / setTier(0) 一律回到这里 ——
     * 不存在「回到引擎出厂值」这回事。
     */
    base?: ThermalTier;
}

/**
 * @en Tunables of the automatic mode (only take effect with setAutoMode(true)). The current implementation keeps the
 * same names/defaults as the corresponding `ThermalConfig` fields; the type exists so the
 * API has one contract to point at, and so a policy object can be validated in one place.
 * @zh 自动模式的判定参数（只在 setAutoMode(true) 时生效）。当前沿用 `ThermalConfig` 对应字段的
 * 名字与默认值；抽成独立类型是为了给 API 一个明确契约，也便于把校验集中到一处。
 */
export interface ThermalAutoPolicy {
    /** @en Downgrade trigger threshold in percent. Default 10, range 1~100. @zh 降档触发阈值（百分比），默认 10，范围 1~100。 */
    triggerPercent?: number;
    /** @en Spike cap factor applied to the frame-time budget. Default 3, range 1~10. @zh 单帧钳制倍数（相对帧时间预算），默认 3，范围 1~10。 */
    spikeCapFactor?: number;
    /** @en Minimum interval between two automatic actions, in seconds. Default 10, range 0~60. @zh 两次自动动作之间的最小间隔（秒），默认 10，范围 0~60。 */
    cooldownSeconds?: number;
    /** @en Quiet period after a downgrade before the first probe upgrade, in seconds. Default 60. @zh 降档后到第一次试探升档的静默期（秒），默认 60。 */
    probeIntervalSeconds?: number;
    /**
     * @en Upgrade observation window in seconds. When it elapses, the average frame time collected
     * after the upgrade is compared with the current budget: staying on the trigger line means the
     * upgrade held; exceeding it means it failed (counted as a failure, then stepped back down
     * immediately). The observation never outlasts the sampling window, and it is only settled once
     * the window holds enough valid foreground samples — a suspended/backgrounded gap produces no
     * frames, so judging on the one or two frames after returning would roll back a healthy upgrade.
     * Default 15.
     * @zh 升档观察期（秒）。到点时拿升档后攒下的平均帧时间和当前预算比：不超过触发线 = 撑住了；
     * 超过 = 升档失败（记失败并立即降回一档）。观察期不会超过采样窗；而且只有窗里攒够有效的
     * 前台样本才结算 —— 切后台 / 挂起期间不出帧，拿回来那一两帧判档会把撑住的升档误降回去。
     * 默认 15。
     */
    recoveryProbeSeconds?: number;
    /** @en Base backoff after a failed upgrade, in seconds (doubles per failure). Default 60. @zh 升档失败的基础退避（秒），连续失败翻倍，默认 60。 */
    recoveryBackoffSeconds?: number;
    /** @en Backoff cap in seconds, must be >= recoveryBackoffSeconds. Default 600. @zh 退避上限（秒），必须 >= recoveryBackoffSeconds，默认 600。 */
    recoveryBackoffMaxSeconds?: number;
    /** @en Whether automatic upgrade is allowed; false = downgrade only. Default true. @zh 是否允许自动升档；false = 只降不升，默认 true。 */
    enableAutoUpgrade?: boolean;
    /** @en Warm-up period after enable, in seconds, no decision is made during it. Default 20. @zh 启用后的预热期（秒），期间不判定，默认 20。 */
    warmupSeconds?: number;
    /** @en Frame-time sliding window length, in seconds. Default 20. @zh 帧时间滑动窗口长度（秒），默认 20。 */
    windowSeconds?: number;
}

/**
 * @en Configurable parameters of the thermal strategy. Every field is optional and carries a default value.
 * @zh 温控策略的可配置参数。所有字段均可选并带有默认值。
 */
export interface ThermalConfig {
    /**
     * @en Down-grade trigger threshold in percent over the frame time budget. Default 10.
     * @zh 降档触发阈值（相对帧时间预算超出的百分比），默认 10。
     */
    triggerPercent?: number;
    /**
     * @en Spike cap factor applied to the frame-time budget when feeding the sampler. Default 3,
     * range 1~10. Values outside the range are clamped; 0 / negative values are not allowed because
     * the sampler interprets 0 as "disable capping", which lets a single loading spike trigger a
     * downgrade. The effective cap is `max(budget * factor, budget + 4ms)`, so 1 still leaves 4ms
     * of headroom and a sustained overload can still trigger a downgrade.
     * @zh 喂给采样器的单帧钳制倍数（相对帧时间预算）。默认 3，范围 1~10；越界会钳制。
     * 0 / 负数不允许：采样器把 0 解释为"关闭钳制"，会让一次加载尖刺误触发降档。
     * 实际 cap 取 `max(预算 × factor, 预算 + 4ms)`：1 也保留 4ms 余量，持续过载仍能触发降档。
     */
    spikeCapFactor?: number;
    /**
     * @en Sliding window length in seconds used to average the frame time. Default 20.
     * @zh 平均帧时间的滑动窗口时长（秒），默认 20。
     */
    windowSeconds?: number;
    /**
     * @en Minimum allowed frame rate. Default 30.
     * @zh 允许的最低帧率，默认 30。
     */
    minFrameRate?: number;
    /**
     * @en Minimum allowed rendering scale. Default 0.7 (three tiers: 1.00 / 0.85 / 0.70).
     * @zh 允许的最低渲染缩放，默认 0.7（三档 1.00 / 0.85 / 0.70）。
     */
    minScale?: number;
    /**
     * @en Whether the thermal controller may lower the rendering scale. Default true.
     *
     * IMPORTANT: the engine's runtime shading scale only resizes the render targets of 3D
     * cameras. It does NOT scale a Canvas/UI camera, so a full-screen 2D Sprite/UI shader keeps
     * running at native resolution. If the game's dominant load is 2D/UI, set this to false and
     * use the frame-rate lever only.
     * @zh 是否允许温控降低渲染缩放，默认 true。
     *
     * 注意：引擎的运行时 shadingScale 只缩放 3D 相机的渲染目标，不会缩放 Canvas/UI 相机。
     * 因此全屏 2D Sprite/UI Shader 仍按原生分辨率运行。如果游戏主负载是 2D/UI，应设为 false，
     * 只使用帧率杠杆。
     */
    enableScale?: boolean;
    /**
     * @en Whether the frame-rate lever is available. Default true. Set false to keep only the
     * scale lever (e.g. "lower resolution, never lower fps" products).
     * @zh 帧率杠杆是否可用，默认 true。设为 false 只保留分辨率杠杆
     * （"只降分辨率、绝不降帧率"的产品）。与 enableScale 对称。
     */
    enableFrameRate?: boolean;
    /**
     * @en Custom scale tier ladder (descending, between 1.0 and minScale). Default [0.85, 0.7].
     * @zh 自定义分辨率档位梯度（降序，介于 1.0 与 minScale 之间）。默认 [0.85, 0.7]。
     */
    scaleTiers?: number[];
    /**
     * @en Custom frame-rate tier ladder (descending). Default [60, 30].
     * @zh 自定义帧率档位梯度（降序）。默认 [60, 30]。
     */
    frameRateTiers?: number[];
    /**
     * @en Cool-down time in seconds between two consecutive adjustments. Default 10.
     * @zh 两次调整之间的冷却时间（秒），默认 10。
     */
    cooldownSeconds?: number;
    /**
     * @en Warm-up time after enable/resume in seconds. No action is taken during this period so
     * that startup jank (shader compilation, scene loading) does not trigger a false downgrade.
     * Default 20 (aligned with the default sampling window).
     * @zh 启用/恢复后的预热时长（秒）。预热期内不动作，避免启动卡顿（shader 编译、场景加载）
     * 触发误降档。默认 20，与默认采样窗口对齐。
     */
    warmupSeconds?: number;
    /**
     * @en Master switch for probe-based automatic upgrade. When false (default), the thermal control
     * is downgrade-only (auto-UP never fires; manual stepUp() still works). When true, the controller
     * actively probes to upgrade one tier after a downgrade (see the auto-upgrade probe).
     * The current implementation keeps it false by default so that "downgrade effectiveness + temperature drop" can be
     * measured in isolation; enable it to also verify the full downgrade→probe-upgrade loop.
     * @zh 试探式自动升档的总开关。默认 false：温控"只降不升"（自动升档永不触发，手动 stepUp() 仍可用）。
     * 设为 true 后，控制器会在降档后主动试探升档（见自动升档试探）。
     * 当前默认关闭，便于单独测量"降档有效性 + 温度下降"；开启后可验证完整的"降档→试探升档"闭环。
     */
    enableAutoUpgrade?: boolean;
    /**
     * @en Quiet period in seconds after a downgrade before the first automatic probe-upgrade.
     * After a successful probe the next probe fires immediately (does NOT wait this interval);
     * only the transition from "idle after a downgrade" to "first probe" uses it. Default 60.
     * @zh 降档后到"第一次"自动试探升档的静默期（秒）。试探成功后立即继续下一档（不等此时长），
     * 只有"降档后从空闲态启动新一轮试探"才用它。默认 60。
     */
    probeIntervalSeconds?: number;
    /**
     * @en Upgrade observation window in seconds. When it elapses, the average frame time collected
     * after the upgrade is compared with the current budget: staying on the trigger line means the
     * upgrade held; exceeding it means it failed (counted as a failure, then stepped back down
     * immediately). The observation never outlasts the sampling window, and it is only settled once
     * the window holds enough valid foreground samples — a suspended/backgrounded gap produces no
     * frames, so judging on the one or two frames after returning would roll back a healthy upgrade.
     * Default 15.
     * @zh 升档观察期（秒）。到点时拿升档后攒下的平均帧时间和当前预算比：不超过触发线 = 撑住了；
     * 超过 = 升档失败（记失败并立即降回一档）。观察期不会超过采样窗；而且只有窗里攒够有效的
     * 前台样本才结算 —— 切后台 / 挂起期间不出帧，拿回来那一两帧判档会把撑住的升档误降回去。
     * 默认 15。
     */
    recoveryProbeSeconds?: number;
    /**
     * @en Base recovery backoff in seconds after a failed upgrade. Doubles on each consecutive
     * failure. Default 60.
     * @zh 升档失败后的基础退避时长（秒），连续失败翻倍。默认 60。
     */
    recoveryBackoffSeconds?: number;
    /**
     * @en Maximum recovery backoff in seconds. Default 600.
     * @zh 升档退避上限（秒）。默认 600。
     */
    recoveryBackoffMaxSeconds?: number;
    /**
     * @en Whether the thermal module enables FSR when it lowers the shading scale. Default true.
     *
     * IMPORTANT: FSR upscales the SAME 3D render target that shadingScale shrinks. It cannot
     * compensate a Canvas/UI camera's resolution, because the UI pass is rendered after the 3D
     * upscale at native resolution. For 2D/UI-heavy games, keep enableScale/enableFsr false and
     * use the frame-rate lever only.
     * Requires the custom pipeline (`WebPipeline` with the 'Builtin' builder, i.e. the
     * custom-pipeline + custom-pipeline-builtin-scripts features) and an FSR material
     * (pipeline/post-process/fsr1, e.g. builtin-fsr.mtl) passed via `fsrMaterial` /
     * `setFsrMaterial`. Without a material it falls back to plain downsampling.
     * @zh 温控降分辨率时是否启用 FSR。默认 true。需要自定义管线（`WebPipeline` + 'Builtin' builder，
     * 即启用 custom-pipeline + custom-pipeline-builtin-scripts 特性）以及一份 FSR 材质
     * （pipeline/post-process/fsr1，例如 builtin-fsr.mtl），通过 `fsrMaterial` / `setFsrMaterial`
     * 传入。没有材质时回退为普通降采样。
     */
    enableFsr?: boolean;
    /**
     * @en Optional FSR material (pipeline/post-process/fsr1). If omitted, the material already
     * assigned to the camera's `BuiltinPipelineSettings` is used. The game can load
     * builtin-fsr.mtl and pass it here, or call thermal.setFsrMaterial(material) after loading.
     * @zh 可选的 FSR 材质（pipeline/post-process/fsr1）。不传时使用相机 `BuiltinPipelineSettings`
     * 上已配置的材质。游戏可以加载 builtin-fsr.mtl 后传进来，或加载完成后调用
     * thermal.setFsrMaterial(material)。
     */
    fsrMaterial?: Material;
    /**
     * @en FSR sharpness in [0, 1]. Default 0.8.
     * @zh FSR 锐度，范围 [0, 1]，默认 0.8。
     */
    fsrSharpness?: number;
}

/**
 * @en A function that returns the current high-resolution timestamp in milliseconds.
 * @zh 返回当前高精度时间戳（毫秒）的函数。
 */
export type FrameTimeSource = () => number;

/**
 * @en Samples raw frame time on the JS side without touching core.
 * @zh 在 JS 侧自采原始帧时间，不动 core。
 */
export interface IFrameTimeSampler {
    start (): void;
    stop (): void;
    getAverageFrameTimeMs (): number;
    /**
     * @en Number of samples currently in the window. Optional; when provided, the controller refuses to
     * decide on a nearly-empty window (a single slow gap would otherwise dominate the average).
     * @zh 当前窗口内的样本数。可选；提供后控制器不会在"半空窗口"上下判定
     * （否则一个异常慢帧就会把均值拉爆，导致误降档）。
     */
    getSampleCount?(): number;
    /**
     * @en Time span covered by the samples in the window, in milliseconds. Optional; when provided,
     * the controller requires half a window of coverage before deciding (a fixed sample count is
     * unreachable at low frame rates). Samplers that do not provide it keep the count-only behavior.
     * @zh 窗口内样本覆盖的时间跨度（ms）。可选；提供后控制器要求至少半个窗口的覆盖度才判定
     * （低帧率下固定条数永远达不到）。未提供的采样器保持只看条数的旧行为。
     */
    getWindowSpanMs?(): number;
    /**
     * @en Effective time actually covered by the recorded samples, in milliseconds: the sum of the
     * recorded frame times. Unlike the first-to-last span, a suspended/backgrounded gap contributes
     * nothing — the sampler drops intervals above `MAX_FRAME_DELTA_MS` without recording them — so a
     * decision can never be made on a window whose coverage was inflated by time the app did not
     * render. Optional; without it the controller falls back to `getWindowSpanMs`.
     * @zh 窗口内样本真正覆盖的有效时长（ms）：各样本帧时间之和。与"首尾跨度"不同，挂起/后台的
     * 整段间隔不计入（采样器把超过 `MAX_FRAME_DELTA_MS` 的间隔整段丢掉、不记样本），所以判定
     * 不会拿被"没渲染的时间"注水的窗口当证据。可选；未提供时控制器回退到 `getWindowSpanMs`。
     */
    getCoverageMs?(): number;
    reset (): void;
    /**
     * @en Length of the sliding window in seconds. Optional: when provided, the controller aligns its
     * resume() warm-up with this length, so the first post-resume decision is not based on a half-empty window.
     * @zh 滑动窗口长度（秒）。可选：提供后，控制器的 resume() 预热会对齐到这个长度，
     * 避免恢复后的第一次决策建立在"半空的窗口"上。
     */
    windowSeconds?: number;
    /**
     * @en Caps the frame time of a single sample, in milliseconds. Optional; when the controller provides it,
     * the sampler records any longer interval at the cap, so one stall (GC, asset upload, devtools throttling)
     * counts as a single slow frame instead of being averaged in at full length. 0 or negative disables it.
     * @zh 单帧帧时间上限（毫秒）。可选；控制器提供后，采样器会把更长的间隔按上限记入窗口，
     * 使一次停顿（GC、资源加载、开发者工具节流）只算作"一帧慢"，而不是按原长度参与平均。
     * 传 0 或负数表示不启用。
     */
    setFrameTimeCapMs?(ms: number): void;
}

/**
 * @en Decision made by the thermal strategy for a single update step.
 * @zh 温控策略单步更新时给出的决策。
 */
export type ThermalStrategyAction = 'NONE' | 'DOWN';

/**
 * @en Direction of one executed thermal action.
 * @zh 一次实际执行的温控动作方向。
 */
export type ThermalActionDirection = 'DOWN' | 'UP';

/**
 * @en Lever changed by one thermal action.
 * @zh 一次温控动作改动的杠杆。
 */
export type ThermalActionLever = 'frameRate' | 'scale';

/**
 * @en Detailed information about one executed thermal action. Emitted after the action has been
 * applied, so from/to are the real values.
 * @zh 一次实际执行的温控动作详情。在动作生效后发出，from/to 是真实前后值，level 是新等级。
 */
export interface ThermalActionEvent {
    direction: ThermalActionDirection;
    lever: ThermalActionLever;
    from: number;
    to: number;
    timestamp: number;
    avgMs?: number;
    targetMs?: number;
    reason?: 'trigger' | 'recover' | 'manual';
}

/**
 * @en Snapshot of the current thermal state.
 * @zh 当前温控状态快照。
 */
export interface ThermalState {
    frameRate: number;
    shadingScale: number;
    /** Whether the scale lever is currently allowed to move. */
    scaleEnabled: boolean;
    enabled: boolean;
    paused: boolean;
}

/**
 * @en Minimal strategy: frame time budget plus hysteresis.
 * @zh 最小策略：帧时间预算 + 迟滞。
 */
export interface IThermalStrategy {
    update (avgMs: number, targetMs: number): ThermalStrategyAction;
    setThreshold (percent: number): void;
    setCooldownSeconds (seconds: number): void;
    reset (): void;
}

/**
 * @en Executes a thermal action (frame rate / rendering scale).
 * @zh 执行温控动作（帧率 / 渲染缩放）。
 */
export interface IThermalAction {
    stepDown (): boolean;
    stepUp (): boolean;
    restore (): void;
    /**
     * @en Returns the current value of this lever (frame rate or shading scale).
     * @zh 返回该杠杆的当前值（帧率或渲染缩放）。
     */
    getCurrent (): number;
    /**
     * @en Enables/disables this lever. Optional so simple test doubles stay valid.
     * @zh 启用/禁用该杠杆。可选方法，便于测试替身保持兼容。
     */
    setEnabled? (enabled: boolean): void;
    /**
     * @en Whether this lever is enabled. Defaults to true when not implemented.
     * @zh 该杠杆是否启用。未实现时默认视为 true。
     */
    isEnabled? (): boolean;
}

/**
 * @en FSR controller used by the resolution action. It enables FSR when shadingScale < 1 and
 * restores the original FSR settings when the scale is restored.
 * @zh 分辨率动作使用的 FSR 控制器。shadingScale < 1 时启用 FSR，恢复缩放时还原原 FSR 设置。
 */
export interface IFsrBinding {
    apply (scale: number): void;
    restore (): void;
    setMaterial? (material: Material | null): void;
    /**
     * @en Enables/disables FSR without removing the scale lever. Disabling restores the
     * camera's original FSR settings. Optional for test doubles.
     * @zh 启用/禁用 FSR（不影响 scale 杠杆）。禁用时会还原相机原来的 FSR 设置。可选方法，便于测试替身。
     */
    setEnabled? (enabled: boolean): void;
    /**
     * @en Whether the cached camera/settings are stale and FSR needs to resolve the camera again
     * (scene switch, destroyed camera, or a camera that appeared after the scale was lowered).
     * Optional so simple test doubles stay valid.
     * @zh 缓存的相机/设置是否已失效、需要重新解析相机（换场景、相机销毁，或降档后相机才创建）。
     * 可选，便于测试替身保持兼容。
     */
    needsResolve?(): boolean;
    /**
     * @en Whether FSR is currently enabled.
     * @zh FSR 当前是否启用。
     */
    isEnabled? (): boolean;
}
