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

import { warn as debugWarn } from '../../../core/platform/debug';
import type { IThermalAction, ThermalTier } from '../types';
import { TIER_FIELDS, clampTierIndex } from '../tier-ladder';
import type { ThermalTierField } from '../tier-ladder';

const EPSILON = 1e-6;

/** 每个字段最多走几档的硬上限 */
const MAX_STEPS_PER_APPLY = 64;

/**
 * @en Execution context of the tier appliers: the levers a tier field maps onto.
 * @zh 档位执行器的上下文：每个档位字段映射到的杠杆。
 */
export interface TierApplyContext {
    readonly frameRateAction?: IThermalAction;
    readonly scaleAction?: IThermalAction;
}

/**
 * @en One field that a tier application really changed. The engine emits one `onAction` event per entry
 * (one event per field), so downstream metrics that aggregate "one action = one lever" keep working.
 * @zh 一次档位应用里真正变化的一个字段。按条目逐条发 `onAction`（一字段一事件），
 * 让按"一次动作 = 一根杠杆"聚合的下游统计不受影响。
 */
export interface TierApplyChange {
    readonly lever: ThermalTierField;
    readonly from: number;
    readonly to: number;
}

/**
 * @en Options of `TierAction.applyTier()`.
 * @zh `TierAction.applyTier()` 的选项。
 */
export interface TierApplyOptions {
    /**
     * @en Only apply these fields (default: every registered field). Used by the state machine to
     * exclude a disabled / latched lever while still applying the rest of the tier.
     * @zh 只应用这些字段（缺省 = 全部已注册字段）。状态机用它排除被禁用/被锁住的杠杆，
     * 同时仍然把这一档的其余字段应用掉。
     */
    fields?: readonly ThermalTierField[];
    /**
     * @en How many tiers a field may walk in this call (default: unlimited, i.e. walk all the way to
     * the target value). `1` = "advance at most one tier".
     * @zh 本次调用中每个字段最多走几档（缺省 = 不限制，直接走到目标值）。`1` = "最多前进一档"。
     */
    stepLimit?: number;
    /**
     * @en Optional collector: every field that really changed is pushed here (in `TIER_FIELDS`
     * order), so the caller can emit one action event per field without re-reading the levers.
     * @zh 可选的收集器：每个真正变化的字段会按 `TIER_FIELDS` 顺序被推进去，
     * 调用方据此"一字段一事件"，不必自己再读一遍杠杆。
     */
    changes?: TierApplyChange[];
}

/**
 * @en Drives one lever towards a target value. `FrameRateAction` / `ScaleAction` only expose
 * stepDown()/stepUp() (no setter currently), so "apply a tier" is expressed as "step towards the
 * target until it is reached, the lever refuses to move, or the step budget runs out".
 * Returns whether the lever actually moved.
 * @zh 把一个杠杆推向目标值。`FrameRateAction` / `ScaleAction` 当前只有 stepDown()/stepUp()
 * （没有 setter），所以"应用一档"就表达成"朝目标值逐档走，直到到位/走不动/步数用尽"。
 * 返回杠杆是否真的动过。
 */
function stepTowards (action: IThermalAction | undefined, target: number, stepLimit: number): boolean {
    if (!action || !Number.isFinite(target)) {
        return false;
    }
    let moved = false;
    // 上一次的步进方向：-1 向下（降档），+1 向上（升档），0 还没走过。
    let dir = 0;
    const limit = Math.min(stepLimit, MAX_STEPS_PER_APPLY);
    for (let i = 0; i < limit; i++) {
        const before = action.getCurrent();
        if (!Number.isFinite(before) || Math.abs(before - target) <= EPSILON) {
            break;
        }
        const want = before > target ? -1 : 1;
        // 方向反转 = 上一次已经越过了目标值（阶梯里写的值杠杆根本到不了，
        // 比如阶梯写 scale=0.85、而档位梯度只有 1.00 / 0.70）。
        // 这时必须停：继续走就会在相邻两档之间反复横跳，既白改几十次渲染参数，
        // 又让落点绕回出发值，调用方误判成"没移动"。
        if (dir !== 0 && want !== dir) {
            break;
        }
        dir = want;
        const ok = want < 0 ? action.stepDown() : action.stepUp();
        if (!ok) {
            break;
        }
        moved = true;
        // 值没变（测试替身 / 杠杆被禁用 / 外部钳制）：再走也是原地打转，立即停。
        if (Math.abs(action.getCurrent() - before) <= EPSILON) {
            break;
        }
    }
    return moved;
}

/**
 * @en Field → applier registry. This is the place a tier field is turned into a lever operation.
 * Adding a new lever requires a field in `ThermalTier`, an entry in `TIER_FIELDS`, an entry here,
 * and an action implementation; the controller and strategy do not assume a fixed field count.
 * @zh 字段 → 处理器注册表。档位字段在这里变成杠杆操作。新增一根杠杆需要：
 * `ThermalTier` 加字段、`TIER_FIELDS` 加一项、这里加一项、并实现对应 action；
 * 控制器与策略不假设字段数量固定。
 *
 * 当前只注册 frameRate / scale；用户写了没注册的键被 `validateLadder()` 直接忽略（不告警）。
 */
export const TIER_APPLIERS: Readonly<Record<ThermalTierField,
(value: number, ctx: TierApplyContext, stepLimit: number) => boolean>> = {
    frameRate: (value, ctx, stepLimit) => stepTowards(ctx.frameRateAction, value, stepLimit),
    scale: (value, ctx, stepLimit) => stepTowards(ctx.scaleAction, value, stepLimit),
};

/**
 * @en Executes a tier by index. It owns the ladder (index 0 = base) and the current index; every
 * leverage change goes field by field through `TIER_APPLIERS`, so the state machine never needs to
 * know how many fields a tier has.
 * @zh 按索引执行档位。它持有阶梯（索引 0 = base）与当前索引；每一次杠杆变化都逐字段走
 * `TIER_APPLIERS`，所以状态机不需要知道一档里有几个字段。
 */
export class TierAction {
    private _ladder: ThermalTier[];
    private _context: TierApplyContext;
    /** 当前档位索引（0 = base，阶梯展开） */
    private _index = 0;
    /** 「阶梯值杠杆到不了」的告警去重：index + 字段 */
    private _warnedUnreachable = new Set<string>();

    /**
     * 阶梯声明的值不在杠杆的档位梯度里（例如阶梯写 scale=0.85、梯度只有 1.00 / 0.70）。
     * 这时已经停在最近的一档，但和声明不一致 —— 明确告警一次，别让用户以为温控坏了。
     *
     * 这是实际降档失败时唯一的线索（含 landed 值）；不要与设表期检查合并 —— 设表期检查已删除。
     * 去重键带上声明值：同一张表反复走到同一档保持安静，换表后同一索引上的新声明值必须再告警。
     */
    private _warnUnreachable (index: number, field: ThermalTierField, declared: number, landed: number): void {
        const key = `${index}:${field}:${declared}`;
        if (this._warnedUnreachable.has(key)) {
            return;
        }
        this._warnedUnreachable.add(key);
        debugWarn(`[Thermal] tier ${index} ${field}=${declared} unreachable; stopped at ${landed}; align the tier with lever levels`);
    }

    /**
     * @param ladder - The flattened ladder, index 0 = base (see tier-ladder.ts).
     * @param context - The levers the tier fields map onto.
     */
    constructor (ladder: ThermalTier[], context: TierApplyContext) {
        this._ladder = TierAction._clone(ladder);
        this._context = context;
    }

    private static _clone (ladder: ThermalTier[]): ThermalTier[] {
        const copy: ThermalTier[] = [];
        const list = Array.isArray(ladder) ? ladder : [];
        for (const tier of list) {
            const item: ThermalTier = {};
            for (const field of TIER_FIELDS) {
                const value = tier ? tier[field] : undefined;
                if (typeof value === 'number' && Number.isFinite(value)) {
                    item[field] = value;
                }
            }
            // 回调不是档位字段，不参与合并/比较，但必须跟着档位对象一起走 —— 否则
            // setLadder 之后 getTier() 拿到的档位就没有 onApply 了。
            if (tier && typeof tier.onApply === 'function') {
                item.onApply = tier.onApply;
            }
            copy.push(item);
        }
        return copy;
    }

    /**
     * @en Replaces the ladder (e.g. the two-axis tier tables changed at runtime). The current index
     * is clamped into the new table.
     * @zh 替换阶梯（例如运行时换了两轴档位表）。当前索引会钳进新表。
     */
    public setLadder (ladder: ThermalTier[]): void {
        this._ladder = TierAction._clone(ladder);
        this._index = this._clampIndex(this._index) ?? 0;
    }

    /** @en The flattened ladder, index 0 = base (a copy). @zh 扁平阶梯，索引 0 = base（副本）。 */
    public getLadder (): ThermalTier[] {
        return TierAction._clone(this._ladder);
    }

    /** @en The tier at `index`, or null when out of range. @zh 指定索引的档位；越界返回 null。 */
    public getTier (index: number): ThermalTier | null {
        const clamped = this._clampIndex(index);
        return clamped === null ? null : TierAction._clone([this._ladder[clamped]])[0];
    }

    /** @en The last applied tier index (0 = base). @zh 最近应用的档位索引（0 = base）。 */
    public getCurrent (): number {
        return this._index;
    }

    /**
     * @en Sets the current index without touching the levers (the state machine owns "when to
     * apply"). Out-of-range values are clamped; using this for user input should go through
     * `applyTier()`, which also warns.
     * @zh 只记索引、不动杠杆（"何时 apply"由状态机决定）。越界会钳制；用户输入走 `applyTier()`，
     * 那条路径还会告警。
     */
    public setCurrent (index: number): void {
        this._index = this._clampIndex(index) ?? 0;
    }

    /**
     * @en Applies the tier at `index`: every registered field present on that tier is driven towards
     * the tier's value through its applier. Returns whether any lever moved. `FrameRateAction` /
     * `ScaleAction` have no setter currently, so a far-away target is walked one tier at a time
     * (bounded); setTier(n) relies on the unlimited (default) form.
     * @zh 应用索引处的档位：该档上出现的每个已注册字段，按注册表朝目标值驱动对应杠杆。
     * 返回是否有杠杆动过。当前 `FrameRateAction` / `ScaleAction` 没有 setter，所以远目标会被
     * 逐档走过去（有上限）；setTier(n) 用缺省的"不限制"形式。
     */
    public applyTier (index: number, options?: TierApplyOptions): boolean {
        const clamped = this._clampIndex(index);
        if (clamped === null) {
            return false;
        }
        const tier = this._ladder[clamped];
        const fields = options && options.fields ? options.fields : TIER_FIELDS;
        const stepLimit = options && typeof options.stepLimit === 'number'
            ? Math.max(1, options.stepLimit)
            : Number.POSITIVE_INFINITY;
        const collect = options ? options.changes : undefined;
        let moved = false;
        for (const field of fields) {
            const value = tier[field];
            const applier = TIER_APPLIERS[field];
            if (typeof value !== 'number' || !applier) {
                continue;
            }
            const leverAction = field === 'scale' ? this._context.scaleAction : this._context.frameRateAction;
            const before = leverAction ? leverAction.getCurrent() : undefined;
            const stepMoved = applier(value, this._context, stepLimit);
            if (stepMoved) {
                moved = true;
                const after = leverAction ? leverAction.getCurrent() : undefined;
                if (collect && before !== undefined && after !== undefined
                    && Math.abs(after - before) > EPSILON) {
                    collect.push({ lever: field, from: before, to: after });
                }
                if (after !== undefined && Math.abs(after - value) > EPSILON) {
                    this._warnUnreachable(clamped, field, value, after);
                }
            }
        }
        if (moved) {
            this._index = clamped;
        }
        return moved;
    }

    /**
     * 把索引静默钳进 `[0, N-1]`。空表返回 null。
     */
    private _clampIndex (index: number): number | null {
        if (this._ladder.length === 0) {
            return null;
        }
        return clampTierIndex(this._ladder.length, index);
    }
}
