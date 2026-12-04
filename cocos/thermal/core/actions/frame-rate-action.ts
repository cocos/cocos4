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
import { cclegacy } from '../../../core/global-exports';
import { defaultReadCurrentFps } from '../thermal-controller';
import type { IThermalAction } from '../types';
import { buildLevels } from './levels';
import {
    defaultSoftwareFrameLimitEnabled,
    SOFTWARE_FRAME_LIMIT_THRESHOLD,
    SoftwareFrameLimiter,
} from '../software-frame-limiter';
import type { FrameTickTarget } from '../software-frame-limiter';

const LEVEL_EPSILON = 1e-6;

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
 * `restore()` and on `setTiers()`, so a game that never uses thermal stays on the v4.0.0 code path.
 * @zh 温控的帧率动作：按离散档位逐档降/升帧率，绝不一步到地板。构造时记录原帧率，restore() 还原。
 *
 * 当温控把帧率压到 60 以下（且低于项目原帧率）时，本动作会挂上 {@link SoftwareFrameLimiter}：
 * 部分小游戏平台会忽略 preferred frame rate，仍按 60Hz 出 tick。回升、`restore()`、`setTiers()`
 * 时都会卸载，所以不用温控的项目仍走 v4.0.0 的路径。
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
     * 物理子步的原始值。只在第一次需要时记录；restore() 里只还原"确实改过"的情况。
     * null = 从未改过物理配置。
     */
    private _physicsMaxSubSteps: number | null = null;
    /** 温控最后一次实际写进 PhysicsSystem.maxSubSteps 的值；restore 只还原"这个值还在"的情况。 */
    private _physicsAppliedSubSteps: number | null = null;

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
        this._minFrameRate = minFrameRate;
        this._writeFrameRate = writeFrameRate;
        this._readFrameRate = readFrameRate;
        this._limiter = limiter;
        this._originalFrameRate = readFrameRate();
        this._currentFrameRate = this._originalFrameRate;
        this._tiers = (tiers || []).slice();
        this._levels = buildLevels(this._originalFrameRate, this._tiers, minFrameRate);
    }

    /** 外部可能直接改 game.frameRate（项目自带的 setFps、其他系统），决策前读实时值 */
    private _syncCurrent (): void {
        const live = this._readFrameRate();
        if (typeof live === 'number' && Number.isFinite(live) && live > 0) {
            this._currentFrameRate = live;
        }
    }

    /**
     * @en Keeps the software frame limiter attached exactly while thermal drives the rate below 60
     * and below the project's original rate. A project that already runs at 30 on a platform that
     * ignores it keeps the v4.0.0 behaviour; only thermal's own downgrade is compensated.
     * @zh 只在温控把帧率压到 60 以下、且低于项目原帧率期间保持软件限帧挂载。项目自己就设在 30 的情况
     * 仍按 v4.0.0 行为（平台忽略），只补偿温控自己造成的降帧。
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
     * @en Makes sure PhysicsSystem runs enough substeps for the new frame interval. The engine
     * defaults to 1 substep of 1/60s; after thermal lowers the frame rate to 30 the frame interval
     * is 1/30s, so one substep would simulate only half of real time. Kept optional at runtime
     * (never statically imports physics) so thermal does not pull the physics module into the build.
     * @zh 确保 PhysicsSystem 在新帧间隔下有足够的子步。引擎默认 1 个子步（1/60s）；温控降到 30fps
     * 后帧间隔是 1/30s，只跑 1 个子步会让物理只模拟一半的真实时间。运行时可选访问，绝不静态
     * import 物理模块，避免 thermal 把物理拖进包。
     */
    private _ensurePhysicsSubSteps (): void {
        const sys = cclegacy.PhysicsSystem?.instance;
        if (!sys) {
            return;
        }
        const fixed = typeof sys.fixedTimeStep === 'number' && sys.fixedTimeStep > 0
            ? sys.fixedTimeStep : 1 / 60;
        const interval = 1 / Math.max(1, Number(game.frameRate) || 60);
        const need = Math.max(1, Math.ceil(interval / fixed));
        const current = typeof sys.maxSubSteps === 'number' ? sys.maxSubSteps : 1;
        if (this._physicsMaxSubSteps === null) {
            this._physicsMaxSubSteps = current;
        }
        if (need > current) {
            sys.maxSubSteps = need;
            this._physicsAppliedSubSteps = need;
        }
    }

    /**
     * @en Restores the physics substep count recorded by {@link _ensurePhysicsSubSteps}, but only
     * when it is still at the value thermal may have raised (do not clobber an app that changed it).
     * @zh 还原 {@link _ensurePhysicsSubSteps} 记录的物理子步数；只有当前值仍是温控可能设过的范围
     * 才还原，避免覆盖应用自己改过的 maxSubSteps。
     */
    private _restorePhysicsSubSteps (): void {
        const sys = cclegacy.PhysicsSystem?.instance;
        if (!sys) {
            return;
        }
        // 只还原"温控自己写进去、而且之后没被应用改过"的值。
        // 旧守卫在 60fps 时右式为 0、条件恒真，会把应用运行期改过的 maxSubSteps 也拉回去。
        if (this._physicsAppliedSubSteps !== null
            && (sys.maxSubSteps ?? 1) === this._physicsAppliedSubSteps) {
            sys.maxSubSteps = this._physicsMaxSubSteps ?? 1;
        }
        this._physicsMaxSubSteps = null;
        this._physicsAppliedSubSteps = null;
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
        this._ensurePhysicsSubSteps();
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
        this._ensurePhysicsSubSteps();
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
     * @en Replaces the frame-rate ladder at runtime. Restores to the original frame rate first,
     * because "tier 1 of the old ladder" has no meaning on the new one.
     * @zh 运行时替换帧率档位梯度。先把帧率还原到原值 —— 旧梯度的档位在新梯度上没有意义。
     */
    public setTiers (tiers: number[], floor?: number): void {
        if (Number.isFinite(floor as number)) {
            this._minFrameRate = floor as number;
        }
        this._tiers = (tiers || []).filter((v) => Number.isFinite(v));
        this._levels = buildLevels(this._originalFrameRate, this._tiers, this._minFrameRate);
        this._currentFrameRate = this._originalFrameRate;
        this._writeFrameRate(this._currentFrameRate);
        this._syncSoftwareFrameLimit(this._currentFrameRate);
        this._ensurePhysicsSubSteps();
    }

    /** 当前帧率档位梯度（不含原始值与地板） */
    public getTiers (): number[] {
        return this._tiers.slice();
    }

    /**
     * @en Restores the frame rate recorded at construction time.
     * @zh 还原到构造时记录的原帧率。
     */
    public restore (): void {
        this._currentFrameRate = this._originalFrameRate;
        this._writeFrameRate(this._originalFrameRate);
        this._syncSoftwareFrameLimit(this._originalFrameRate);
        this._restorePhysicsSubSteps();
    }
}
