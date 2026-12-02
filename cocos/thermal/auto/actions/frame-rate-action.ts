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
import { defaultReadCurrentFps } from '../../core/thermal-controller';
import type { IThermalAction } from '../../core/types';
import { buildLevels } from '../../core/actions/levels';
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
    }
}
