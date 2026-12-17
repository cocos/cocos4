/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated engine source code (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 copies of the Software, and to permit persons to whom the Software is
 furnished to do so, subject to the following conditions:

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
// The direction of a canvas context for a build in which the rtl-text feature is left out: it takes the place of
// `text-direction.ts` then (`cc.config.json`), so it has to export the same names with the same signatures, which a
// test puts to the proof. Every line of text reads left to right there, and the direction of a context is left as the
// canvas of the platform takes it.

export function setContextDirection (context: CanvasRenderingContext2D, direction: 'ltr' | 'rtl'): void {
    // no direction is set on the context
}

export function contextTakesDirection (context: CanvasRenderingContext2D): boolean {
    return false;
}

// Literal replaced by the rtl-text module override, so Rollup can remove the guarded code.
export const RTL_ENABLED: boolean = false;
