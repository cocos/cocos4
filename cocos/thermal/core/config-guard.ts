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

import { warn } from '../../core/platform/debug';
import type { ThermalAutoPolicy, ThermalConfig } from './types';

/**
 * @en Warn-once bookkeeping for API-misuse warnings. One instance per controller: "each key warns
 * once" is per controller, not process-wide, so two independent controllers (or two facade
 * instances in tests) each report their own misuse once.
 * @zh 只 warn 一次的记账，用于 API 误用告警。每个控制器一个实例：「每个 key 只 warn 一次」是按控制器
 * 而不是按进程，两个独立控制器（或测试里的两个门面实例）各自只提醒一次自己的误用。
 */
export class ConfigGuard {
    private readonly _warned = new Set<string>();

    /**
     * @en Emits `warn` once per key.
     * @zh 同一个 key 只 `warn` 一次。
     */
    public warnOnce (key: string, message: string): void {
        if (this._warned.has(key)) {
            return;
        }
        this._warned.add(key);
        warn(message);
    }
}

/**
 * @en Silent clamp into `[min, max]`. `undefined` / non-finite values count as "not provided"
 * (return `undefined`, so the caller keeps its default) and are never clamped.
 * @zh 静默钳制到 `[min, max]`。`undefined` / 非有限值视为"未提供"（返回 `undefined`，
 * 调用方保留默认值），不参与钳制。
 */
function clamp (raw: number | undefined, min: number, max: number): number | undefined {
    if (raw === undefined || !Number.isFinite(raw)) {
        return undefined;
    }
    return Math.min(Math.max(raw, min), max);
}

/**
 * @en Applies the range table to a config in place, silently (only the fields the user actually
 * provided are touched — missing fields stay missing, so the default stays in one place). Called
 * once at construction, never per frame. Out-of-range values are clamped without a warning: wrong
 * config is a development-time mistake, and the legal ranges belong to the integration docs.
 * @zh 对配置就地套用数值范围钳制，静默（只动用户实际提供的字段 —— 没写的保持没写，
 * 默认值只存在于一处）。构造时调用一次，绝不每帧调用。越界值直接钳制、不告警：
 * 写错配置属于开发期问题，合法范围由接入文档承担。
 *
 * `minScale` 需要门面先校验并写回（它同时用于两轴阶梯的地板）。
 */
export function sanitizeConfig (config: ThermalConfig): void {
    config.cooldownSeconds = clamp(config.cooldownSeconds, 0, 60);
    config.probeIntervalSeconds = clamp(config.probeIntervalSeconds, 5, 600);
    config.recoveryProbeSeconds = clamp(config.recoveryProbeSeconds, 5, 60);
    config.recoveryBackoffSeconds = clamp(config.recoveryBackoffSeconds, 5, 600);
    config.recoveryBackoffMaxSeconds = clamp(config.recoveryBackoffMaxSeconds, 60, 3600);
    config.windowSeconds = clamp(config.windowSeconds, 5, 60);
    config.spikeCapFactor = clamp(config.spikeCapFactor, 1, 10);
    config.warmupSeconds = clamp(config.warmupSeconds, 0, 60);
    config.fsrSharpness = clamp(config.fsrSharpness, 0, 1);
}

/**
 * @en Sanitizes `triggerPercent`: `undefined` stays `undefined` (not provided); illegal values
 * (non-finite, < 1 or > 100) fall back to 10 silently instead of being clamped. The same rule
 * serves `sanitizeAutoPolicy` and the facade's constructor path, so `setAutoPolicy` and
 * `enable({triggerPercent})` agree.
 * @zh 校验 `triggerPercent`：`undefined` 保持未提供；非法值（非有限、< 1 或 > 100）静默回落 10
 * 而不是钳制。`sanitizeAutoPolicy` 与门面的构造路径共用这一条规则，`setAutoPolicy` 与
 * `enable({triggerPercent})` 行为一致。
 */
export function sanitizeTriggerPercent (raw: number | undefined): number | undefined {
    if (raw === undefined) {
        return undefined;
    }
    if (!Number.isFinite(raw) || raw < 1 || raw > 100) {
        return 10;
    }
    return raw;
}

/**
 * @en Sanitizes a `ThermalAutoPolicy`. Returns a new object: provided values are silently clamped,
 * omitted ones stay omitted (`undefined` = "don't touch this parameter"), and `triggerPercent` keeps
 * the "illegal → 10" contract instead of being clamped.
 * @zh 校验 `ThermalAutoPolicy`。返回新对象：提供了的值静默钳制，没提供的保持未提供
 * （`undefined` = "不动这个参数"），`triggerPercent` 沿用"非法 → 10"的约定而不是钳制。
 */
export function sanitizeAutoPolicy (policy: ThermalAutoPolicy): ThermalAutoPolicy {
    const out: ThermalAutoPolicy = {};
    out.triggerPercent = sanitizeTriggerPercent(policy.triggerPercent);
    out.cooldownSeconds = clamp(policy.cooldownSeconds, 0, 60);
    out.probeIntervalSeconds = clamp(policy.probeIntervalSeconds, 5, 600);
    out.recoveryProbeSeconds = clamp(policy.recoveryProbeSeconds, 5, 60);
    out.recoveryBackoffSeconds = clamp(policy.recoveryBackoffSeconds, 5, 600);
    out.recoveryBackoffMaxSeconds = clamp(policy.recoveryBackoffMaxSeconds, 60, 3600);
    out.warmupSeconds = clamp(policy.warmupSeconds, 0, 60);
    out.windowSeconds = clamp(policy.windowSeconds, 5, 60);
    out.spikeCapFactor = clamp(policy.spikeCapFactor, 1, 10);
    if (policy.enableAutoUpgrade !== undefined) {
        out.enableAutoUpgrade = policy.enableAutoUpgrade === true;
    }
    return out;
}
