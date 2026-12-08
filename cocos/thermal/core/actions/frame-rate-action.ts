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

import { MINIGAME, WECHAT_MINI_PROGRAM } from 'internal:constants';
import { game } from '../../../game';
import { director } from '../../../game/director';
import { cclegacy } from '../../../core/global-exports';
import { warn as debugWarn } from '../../../core/platform/debug';
import { defaultReadCurrentFps } from '../thermal-controller';
import type { IThermalAction } from '../types';
import { buildLevels, isFrameRateDivisor, largestFrameRateDivisorAtMost } from './levels';
import {
    defaultSoftwareFrameLimitEnabled,
    SOFTWARE_FRAME_LIMIT_THRESHOLD,
    SoftwareFrameLimiter,
} from '../software-frame-limiter';
import type { FrameTickTarget } from '../software-frame-limiter';

const LEVEL_EPSILON = 1e-6;

/** 2D 物理系统注册到 director 的名字（PhysicsSystem2D.ID）；用字符串避免静态 import。 */
const PHYSICS_2D_SYSTEM_ID = 'PHYSICS_2D';

/**
 * @en Read-only view of a physics system's budget fields. Both `PhysicsSystem` (3D) and
 * `PhysicsSystem2D` expose exactly these two public members, so one code path serves both.
 * @zh 物理系统预算字段的只读视图。3D 的 `PhysicsSystem` 与 `PhysicsSystem2D` 都只暴露这两个公开成员，
 * 所以两套系统可以共用同一段补偿代码。
 */
interface PhysicsBudgetTarget {
    fixedTimeStep?: number;
    maxSubSteps?: number;
}

/**
 * @en Bookkeeping for one physics system, so `restore()` puts back what the app had.
 * `applied === null` means "we no longer own this value" (the app changed it and we did not
 * write again), so restore must leave the system alone.
 * @zh 单个物理系统的记账，供 `restore()` 还原业务原来的值。
 * `applied === null` 表示"这个值已经不归我们所有"（业务改过、我们之后没再写），此时 restore 不碰它。
 */
interface PhysicsBudgetRecord {
    /** @en Value to restore to. @zh 回滚目标值。 */
    baseline: number;
    /** @en Last value thermal really wrote, or null. @zh 温控最后一次真正写进去的值，或 null。 */
    applied: number | null;
}

function defaultWriteFrameRate (fps: number): void {
    game.frameRate = fps;
}

/**
 * @en The pacer that the engine's frame loop is driven by. `Game` keeps it private and exposes no
 * accessor, so this module reads the field. Returning null (or a renamed field) only disables the
 * software limiter; it never breaks the loop.
 * @zh 引擎帧循环所用的 pacer。`Game` 将其保持私有且没有访问器，所以这里直接读该字段。
 * 字段缺失（或被改名）只会让软件限帧失效，不会打断帧循环。
 */
function getGamePacer (): FrameTickTarget | null {
    const pacer = (game as unknown as { _pacer?: FrameTickTarget | null })._pacer;
    return pacer ?? null;
}

/**
 * Default limiter: real game pacer, gated to the platforms whose `< 60` request may be ignored.
 * @internal Exported for tests, which verify it resolves the real `Game` pacer.
 */
export function createDefaultLimiter (): SoftwareFrameLimiter {
    return new SoftwareFrameLimiter(
        getGamePacer,
        defaultSoftwareFrameLimitEnabled(MINIGAME, WECHAT_MINI_PROGRAM),
        defaultReadCurrentFps,
    );
}

/**
 * @en Frame rate action of the thermal control: steps the frame rate down/up through discrete
 * tiers, never jumping straight to the floor. The original frame rate is recorded at construction
 * time and restored by restore().
 *
 * While thermal drives the rate below 60 (and below the project's original rate), this action also
 * attaches a {@link SoftwareFrameLimiter}, because some mini-game platforms ignore the preferred
 * frame rate and would keep ticking at 60Hz. The limiter is detached on the way back up, on
 * `restore()`, on `setTiers()`, and as soon as the app writes `game.frameRate` back to 60 itself,
 * so a game that never uses thermal stays on the v4.0.0 code path.
 * @zh 温控的帧率动作：按离散档位逐档降/升帧率，绝不一步到地板。构造时记录原帧率，restore() 还原。
 *
 * 当温控把帧率压到 60 以下（且低于项目原帧率）时，本动作会挂上 {@link SoftwareFrameLimiter}：
 * 部分小游戏平台会忽略 preferred frame rate，仍按 60Hz 出 tick。回升、`restore()`、`setTiers()`、
 * 以及业务自己把 `game.frameRate` 写回 60 时都会卸载，所以不用温控的项目仍走 v4.0.0 的路径。
 */
export class FrameRateAction implements IThermalAction {
    private _originalFrameRate: number;
    private _currentFrameRate: number;
    private _minFrameRate: number;
    private _levels: number[];
    private _tiers: number[];
    private _writeFrameRate: (fps: number) => void;
    private _readFrameRate: () => number;
    private _limiter: SoftwareFrameLimiter;
    /**
     * 物理预算的记账：3D 与 2D 各一条。null = 还没干预过（或已还原）。
     */
    private _physics3D: PhysicsBudgetRecord | null = null;
    private _physics2D: PhysicsBudgetRecord | null = null;
    /** 非法帧率的告警去重（`fps@ceiling`），避免每次换表都刷屏。 */
    private _invalidWarned = new Set<string>();

    /**
     * @param minFrameRate - The floor frame rate. Default 30.
     * @param tiers - Discrete descending tiers used to step down. Default [60, 30]（45 不是 60 的整数因子会 judder）. On 60Hz
     *   displays (typical WeChat mini games), 45 is not an integer division of 60 and may cause
     *   judder; consider passing [60, 30] there.
     * @param readFrameRate - Injectable reader (used by tests). Defaults to reading game.frameRate.
     * @param writeFrameRate - Injectable writer (used by tests). Defaults to writing game.frameRate.
     * @param limiter - Injectable software frame limiter (used by tests). Defaults to one bound to
     *   the real game pacer and gated to mini-game platforms.
     */
    constructor (
        minFrameRate = 30,
        tiers: number[] = [60, 30],
        readFrameRate: () => number = defaultReadCurrentFps,
        writeFrameRate: (fps: number) => void = defaultWriteFrameRate,
        limiter: SoftwareFrameLimiter = createDefaultLimiter(),
    ) {
        this._writeFrameRate = writeFrameRate;
        this._readFrameRate = readFrameRate;
        this._limiter = limiter;
        this._originalFrameRate = readFrameRate();
        // 地板也必须合法：buildLevels 会把地板无条件加成档位，45 的地板会绕过 _sanitizeTiers。
        this._minFrameRate = this._sanitizeFloor(minFrameRate);
        this._currentFrameRate = this._originalFrameRate;
        this._tiers = this._sanitizeTiers(tiers || []);
        this._levels = buildLevels(this._originalFrameRate, this._tiers, this._minFrameRate);
    }

    /** 外部可能直接改 game.frameRate（项目自带的 setFps、其他系统），决策前读实时值 */
    private _syncCurrent (): void {
        const live = this._readFrameRate();
        if (typeof live === 'number' && Number.isFinite(live) && live > 0 && live !== this._currentFrameRate) {
            this._currentFrameRate = live;
            // 业务把目标帧率改走（典型是写回 60）时不经过本动作，限帧器的目标还停在旧值。
            // 这里立刻对齐：达到无需限帧的门槛就卸载，否则跟随新的目标值。
            if (this._limiter.attached) {
                if (live >= SOFTWARE_FRAME_LIMIT_THRESHOLD || live >= this._originalFrameRate - LEVEL_EPSILON) {
                    this._limiter.detach();
                } else {
                    this._limiter.setTarget(live);
                }
            }
        }
    }

    /**
     * 过滤掉非整数分频的档位（60Hz 下的 45 会 judder）。构造与 `setTiers()` 共用，
     * 所以两轴配置、运行时调参、自定义阶梯三条入口都不会把 45 留在档位表里。
     */
    private _sanitizeTiers (tiers: number[]): number[] {
        const ceiling = this._originalFrameRate;
        const out: number[] = [];
        for (const value of tiers) {
            if (!Number.isFinite(value)) {
                continue;
            }
            if (!isFrameRateDivisor(value, ceiling)) {
                const key = `${value}@${ceiling}`;
                if (!this._invalidWarned.has(key)) {
                    this._invalidWarned.add(key);
                    debugWarn(`[Thermal] frameRate ${value} rejected: not an integer divisor of ${ceiling} (judder)`);
                }
                continue;
            }
            if (out.indexOf(value) < 0) {
                out.push(value);
            }
        }
        return out;
    }

    /**
     * 地板同样必须是整数分频：`buildLevels()` 会把地板无条件加成档位，非法地板（45）会绕过
     * `_sanitizeTiers()` 直接变成可执行档位。非法值按"配置被拒、回到默认 30"处理（再按天花板
     * 取不超过 30 的最大合法分频），与门面 `_sanitizeMinFrameRate` 的口径一致，不猜用户想要别的数。
     */
    private _sanitizeFloor (floor: number): number {
        const ceiling = this._originalFrameRate;
        if (Number.isFinite(floor) && isFrameRateDivisor(floor, ceiling)) {
            return floor;
        }
        const fallback = largestFrameRateDivisorAtMost(ceiling, 30);
        const key = `floor:${floor}@${ceiling}`;
        if (!this._invalidWarned.has(key)) {
            this._invalidWarned.add(key);
            debugWarn(`[Thermal] minFrameRate ${floor} rejected: not an integer divisor of ${ceiling} (judder); using ${fallback}`);
        }
        return fallback;
    }

    /**
     * @en Keeps the software frame limiter attached exactly while thermal drives the rate below 60
     * and below the project's original rate. A project that already runs at 30 on a platform that
     * ignores it keeps the v4.0.0 behaviour; only thermal's own downgrade is compensated. Once
     * attached, the limiter keeps following the live `game.frameRate` on its own every tick (see
     * `_syncCurrent()` and `SoftwareFrameLimiter`), so a later app write is not stuck under an old
     * target.
     * @zh 只在温控把帧率压到 60 以下、且低于项目原帧率期间保持软件限帧挂载。项目自己就设在 30 的情况
     * 仍按 v4.0.0 行为（平台忽略），只补偿温控自己造成的降帧。挂载之后，限帧器每次 tick 会自己跟随
     * 实时 `game.frameRate`（见 `_syncCurrent()` 与 `SoftwareFrameLimiter`），业务之后改目标不会
     * 被旧目标压住。
     */
    private _syncSoftwareFrameLimit (fps: number): void {
        const thermalDriven = fps > 0
            && fps < SOFTWARE_FRAME_LIMIT_THRESHOLD
            && fps < this._originalFrameRate - LEVEL_EPSILON;
        if (thermalDriven) {
            this._limiter.setTarget(fps);
            this._limiter.attach();
        } else {
            this._limiter.detach();
        }
    }

    /**
     * @en Makes sure the enabled physics systems run enough substeps for the new frame interval.
     * The engine defaults to a single substep of 1/60s and caps the substeps per rendered frame at
     * `maxSubSteps`, so at 30fps one substep only simulates half of real time and every rigid body
     * (and collision timing) runs at half speed. This covers BOTH systems: 3D `PhysicsSystem` and 2D
     * `PhysicsSystem2D` — a 2D game takes the frame-rate lever only (the scale lever does not resize
     * a Canvas/UI camera), so 2D physics is the one that hits a lowered frame rate by default.
     *
     * Both are resolved at runtime (3D through `cclegacy`, 2D through the director's system table) and
     * never imported, so thermal does not pull physics into the build.
     * @zh 确保已启用的物理系统在新帧间隔下有足够的子步。引擎默认 1 个子步（1/60s），且每帧子步数
     * 上限是 `maxSubSteps`；温控降到 30fps 后帧间隔是 1/30s，只跑 1 个子步会让物理只模拟一半的真实
     * 时间（刚体移动、碰撞时序全部半速）。这里同时覆盖两套系统：3D `PhysicsSystem` 与 2D
     * `PhysicsSystem2D` —— 2D 游戏只能用帧率杠杆（scale 不缩 Canvas/UI 相机），所以降帧时 2D 物理
     * 才是默认会踩到的那一个。
     *
     * 两者都在运行时取（3D 走 `cclegacy`，2D 走 director 的系统表），绝不静态 import 物理模块，
     * 避免 thermal 把物理拖进包。
     */
    private _ensurePhysicsBudget (): void {
        const interval = this._physicsFrameInterval();
        this._physics3D = this._raisePhysicsBudget(this._get3DPhysics(), this._physics3D, interval);
        this._physics2D = this._raisePhysicsBudget(this._get2DPhysics(), this._physics2D, interval);
    }

    /** 一帧的真实间隔（秒）。帧率未知 / 为 0（不限帧）时按 60 处理，与改动前一致。 */
    private _physicsFrameInterval (): number {
        const fps = this._currentFrameRate;
        const safe = Number.isFinite(fps) && fps > 0 ? fps : 60;
        return 1 / safe;
    }

    /**
     * 把 `sys.maxSubSteps` 抬到"一个帧间隔能被固定步长整除"的值，并记账以便 restore。
     * 已经够用时不写；只要当前值不归温控所有（还没写过，或业务在写入之后改过），就以当前业务值
     * 作为新的回滚基线 —— 业务连改两次时，第二次也必须被看见。
     */
    private _raisePhysicsBudget (
        sys: PhysicsBudgetTarget | null,
        record: PhysicsBudgetRecord | null,
        interval: number,
    ): PhysicsBudgetRecord | null {
        if (!sys) {
            return record;
        }
        const fixed = typeof sys.fixedTimeStep === 'number' && sys.fixedTimeStep > 0
            ? sys.fixedTimeStep : 1 / 60;
        const need = Math.max(1, Math.ceil(interval / fixed));
        const current = typeof sys.maxSubSteps === 'number' ? sys.maxSubSteps : 1;
        let baseline = record ? record.baseline : current;
        let applied = record ? record.applied : null;
        if (applied === null || current !== applied) {
            // 温控没有"持有"当前值：要么上次只记了基线没写（applied === null，值仍归业务），
            // 要么业务在我们写入之后又改过。两种都以当前业务值作为新基线，否则业务改两次时
            // 第二次的 5 会被第一次记下的 3 覆盖。
            baseline = current;
            applied = null;
        }
        if (need <= current) {
            return record === null && applied === null ? null : { baseline, applied };
        }
        sys.maxSubSteps = need;
        return { baseline, applied: need };
    }

    /**
     * @en Restores the substep budget of both systems, but only while the value is still the one
     * thermal wrote (an app that changed it afterwards keeps its own value).
     * @zh 还原两套系统的子步预算；只有当前值仍是温控写的那个值才还原（业务之后改过的值不动）。
     */
    private _restorePhysicsBudget (): void {
        this._restorePhysicsBudgetOne(this._get3DPhysics(), this._physics3D);
        this._restorePhysicsBudgetOne(this._get2DPhysics(), this._physics2D);
        this._physics3D = null;
        this._physics2D = null;
    }

    private _restorePhysicsBudgetOne (sys: PhysicsBudgetTarget | null, record: PhysicsBudgetRecord | null): void {
        if (!sys || !record || record.applied === null) {
            return;
        }
        const current = typeof sys.maxSubSteps === 'number' ? sys.maxSubSteps : 1;
        if (current === record.applied) {
            sys.maxSubSteps = record.baseline;
        }
    }

    /**
     * @en The 3D physics system, published on `cclegacy` by the physics unit.
     * @zh 3D 物理系统：由 physics 单元挂到 `cclegacy` 上。
     */
    private _get3DPhysics (): PhysicsBudgetTarget | null {
        return (cclegacy.PhysicsSystem?.instance as PhysicsBudgetTarget | undefined) ?? null;
    }

    /**
     * @en The 2D physics system, resolved through the director's system table (`PhysicsSystem2D.ID`).
     * Returns null when the project has no 2D physics, so 2D physics is never imported into the build.
     * @zh 2D 物理系统：通过 director 的系统表解析（`PhysicsSystem2D.ID`）。项目没启用 2D 物理时返回
     * null，这样 2D 物理永远不会被静态 import 进包。
     */
    private _get2DPhysics (): PhysicsBudgetTarget | null {
        const sys = director.getSystem(PHYSICS_2D_SYSTEM_ID);
        return (sys as unknown as PhysicsBudgetTarget | undefined) ?? null;
    }

    /** 档位表降序：返回第一个严格小于 v 的档（= 下一档）。
     *  必须从 i=0 扫起：外部把 game.frameRate 设成 120 时，表内 top 档 60 才是"下一档"，
     *  从 i=1 起会一步跳到 30（跨两档）。 */
    private _nextBelow (v: number): number | null {
        for (let i = 0; i < this._levels.length; i++) {
            if (this._levels[i] < v - LEVEL_EPSILON) return this._levels[i];
        }
        return null;
    }

    /** 返回严格大于 v 的最小档（= 上一档） */
    private _nextAbove (v: number): number | null {
        for (let i = this._levels.length - 1; i >= 0; i--) {
            if (this._levels[i] > v + LEVEL_EPSILON) return this._levels[i];
        }
        return null;
    }

    /**
     * @en Steps the frame rate down by one tier. Returns false once the floor is reached.
     * @zh 帧率降一档。到达地板后返回 false。
     */
    public stepDown (): boolean {
        this._syncCurrent();
        const next = this._nextBelow(this._currentFrameRate);
        if (next === null) {
            return false;
        }
        this._currentFrameRate = next;
        this._writeFrameRate(next);
        this._syncSoftwareFrameLimit(next);
        this._ensurePhysicsBudget();
        return true;
    }

    /**
     * @en Steps the frame rate up by one tier. Returns false once the original frame rate is restored.
     * @zh 帧率升一档。恢复到原帧率后返回 false。
     */
    public stepUp (): boolean {
        this._syncCurrent();
        const next = this._nextAbove(this._currentFrameRate);
        if (next === null) {
            return false;
        }
        this._currentFrameRate = next;
        this._writeFrameRate(next);
        this._syncSoftwareFrameLimit(next);
        // 回到 60fps 时不主动把 maxSubSteps 降回去：多出来的子步会被 accumulator 兜住，
        // 不影响正确性；提前降会让"应用自己改过"的判断更复杂。restore() 才做还原。
        this._ensurePhysicsBudget();
        return true;
    }

    /**
     * @en Returns the current frame rate tier.
     * @zh 返回当前帧率档位。
     */
    public getCurrent (): number {
        this._syncCurrent();
        return this._currentFrameRate;
    }

    /**
     * @en Replaces the frame-rate ladder at runtime. Non-divisor values (45 on 60Hz) are rejected
     * here too, so every entry point ends up with an executable table. By default the lever is
     * restored to the original frame rate first, because "tier 1 of the old ladder" has no meaning on
     * the new one; pass `keepCurrent` when the caller is only re-syncing the table from a ladder it
     * just installed and must not flash the quality back to the top tier.
     * @zh 运行时替换帧率档位梯度。非整数分频值（60Hz 下的 45）在这里同样被拒绝，保证每条入口最终
     * 拿到的都是可执行的表。默认先把帧率还原到原值 —— 旧梯度的档位在新梯度上没有意义；如果调用方只是
     * 按刚装好的阶梯同步档位表、不能把画质闪回顶档，就传 `keepCurrent`。
     */
    public setTiers (tiers: number[], floor?: number, keepCurrent = false): void {
        // 换表前先对齐实时帧率：业务可能在上一次决策之后直接改过 game.frameRate，
        // keepCurrent 若拿旧值对齐，会把限帧器重新挂到业务已经放弃的档位上。
        this._syncCurrent();
        if (Number.isFinite(floor as number)) {
            this._minFrameRate = this._sanitizeFloor(floor as number);
        }
        this._tiers = this._sanitizeTiers(tiers || []);
        this._levels = buildLevels(this._originalFrameRate, this._tiers, this._minFrameRate);
        if (keepCurrent) {
            const current = this._currentFrameRate;
            if (!this._levels.some((value) => Math.abs(value - current) <= LEVEL_EPSILON)) {
                // 只重新对齐内部值，不写引擎：这张表可能是在 enable() 之前同步的，
                // 不能在温控还没接管时就把项目自己的帧率改掉。
                this._currentFrameRate = this._levels.length > 0 ? this._levels[0] : this._originalFrameRate;
            }
        } else {
            this._currentFrameRate = this._originalFrameRate;
            this._writeFrameRate(this._currentFrameRate);
        }
        this._syncSoftwareFrameLimit(this._currentFrameRate);
        this._ensurePhysicsBudget();
    }

    /** 当前帧率档位梯度（不含原始值与地板） */
    public getTiers (): number[] {
        return this._tiers.slice();
    }

    /** 实际可执行的档位（含原始值与地板），供控制器做"声明值是否可达"的体检。 */
    public getLevels (): number[] {
        return this._levels.slice();
    }

    /**
     * @en The frame-rate ceiling recorded at construction (the project's original rate). It is the
     * only correct divisor base for "is this frame rate executable without judder": the ladder must
     * not judge divisibility against a *declared* base (a device tier may declare a lower base than
     * the engine rate, which would wrongly reject legal tiers such as 20 on a 60Hz project).
     * @zh 构造时记录的帧率天花板（项目原帧率）。它是判断"这个帧率能不能不抖地执行"唯一正确的分频
     * 基准：阶梯不能拿*声明的* base 去判整除（设备分档可能把 base 声明得比引擎帧率低，那样会把
     * 60Hz 项目里合法的 20 档误拒）。
     */
    public getCeiling (): number {
        return this._originalFrameRate;
    }

    /**
     * @en Restores the frame rate recorded at construction time.
     * @zh 还原到构造时记录的原帧率。
     */
    public restore (): void {
        this._currentFrameRate = this._originalFrameRate;
        this._writeFrameRate(this._originalFrameRate);
        this._syncSoftwareFrameLimit(this._originalFrameRate);
        this._restorePhysicsBudget();
    }
}
