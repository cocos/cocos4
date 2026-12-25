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

import type { BidiClass } from './text-characters';

// The levels of the units of a line for a build in which the rtl-text feature is left out: it takes the place of
// `text-bidi.ts` then (`cc.config.json`), so it has to export the same names with the same signatures, which a test
// puts to the proof. Every text reads left to right there: every unit has the level 0, a line keeps the order its
// units are given in and no bracket is mirrored, which is what the callers make of these answers. The file stands
// on its own, with nothing from the other modules of the feature.

/**
 * @engineInternal
*/
// The class of a unit of a line: a left-to-right one for a unit of a character, none for no character.
export function getUnitBidiClass (unit: string): BidiClass {
    return unit.length > 0 ? 'L' : '';
}

/**
 * @engineInternal
*/
export function hasRightToLeftUnit (units: string[]): boolean {
    return false;
}

/**
 * @engineInternal
*/
export function resolveBidiLevels (units: string[], isRtl: boolean): number[] {
    return units.map(() => 0);
}

/**
 * @engineInternal
*/
export function getVisualOrder (levels: number[]): number[] {
    return levels.map((level, index) => index);
}

/**
 * @engineInternal
*/
export function getMirroredUnit (unit: string): string {
    return unit;
}
