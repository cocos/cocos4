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

/**
 * @en Builds the descending list of valid levels from the original value down to the floor.
 * It includes the original value, every tier strictly below it, and the floor as the last stop.
 * If the original value is already at or below the floor, a single-element list is returned (no-op).
 * Non-finite inputs (NaN/Infinity) degrade to a single-element list too: NaN would otherwise enter
 * the Set, make `sort` return NaN from its comparator, and silently corrupt the tier table.
 * @zh 构建从原值逐档降到地板的降序档位表：包含原值、所有严格低于原值的中间档、以及地板（末级）。
 * 若原值已低于或等于地板，则返回单元素列表（不动作）。
 * 非有限值（NaN/Infinity）同样退化为单元素列表：否则 NaN 会进 Set，让 sort 的比较函数返回 NaN，
 * 档位表被静默搞坏。
 */
export function buildLevels (original: number, tiers: number[], min: number): number[] {
    if (!Number.isFinite(original) || !Number.isFinite(min)) {
        return [original];
    }
    if (original <= min) {
        return [original];
    }
    const set = new Set<number>();
    set.add(original);
    for (const t of tiers) {
        if (!Number.isFinite(t)) {
            continue;
        }
        if (t < original && t >= min) {
            set.add(t);
        }
    }
    set.add(min);
    return Array.from(set).sort((a, b) => b - a);
}

/**
 * @en Whether `fps` is an integer divisor of `ceiling`. On a 60Hz display a non-divisor (45) makes
 * the frame loop alternate between 1 and 2 vsync intervals — visible judder — so the thermal module
 * rejects it at configuration time instead of silently running a different rate.
 * @zh `fps` 是否为天花板 `ceiling` 的整数分频。60Hz 屏上非整数分频（45）会让帧循环在 1 个和 2 个
 * vsync 间隔之间来回跳，产生可见抖动；温控在配置期直接拒绝，而不是静默跑成别的帧率。
 */
export function isFrameRateDivisor (fps: number, ceiling: number): boolean {
    if (!Number.isFinite(fps) || !Number.isFinite(ceiling) || fps <= 0 || ceiling <= 0) {
        return false;
    }
    const ratio = ceiling / fps;
    return Math.abs(ratio - Math.round(ratio)) <= 1e-6;
}

/**
 * @en The largest legal frame rate that does not exceed `max` (fallback for an illegal floor).
 * @zh 不超过 `max` 的最大合法帧率（非法地板值的回退）。
 */
export function largestFrameRateDivisorAtMost (ceiling: number, max: number): number {
    const start = Math.min(Math.floor(max), Math.floor(ceiling));
    for (let fps = start; fps >= 1; fps--) {
        if (isFrameRateDivisor(fps, ceiling)) {
            return fps;
        }
    }
    return ceiling;
}
