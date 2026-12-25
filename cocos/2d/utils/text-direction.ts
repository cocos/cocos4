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
// The native canvas behind the context of a native platform, which the adapter of the platform keeps in `_nativeObj`.
// A canvas that takes a direction has it as a property that is only written, and tells the direction in effect when it is
// asked; the canvas of a platform that has no direction has neither. The context of a browser has no native canvas.
interface INativeCanvas {
    direction?: string;
    getTextDirection?: () => string;
}

function nativeCanvasOf (context: CanvasRenderingContext2D): INativeCanvas | undefined {
    return (context as unknown as { _nativeObj?: INativeCanvas })._nativeObj;
}

// Sets the direction the lines of a text read in on the context of a canvas.
// A context that has the `direction` property itself, as the context of a browser does, is set it. The context of a
// native platform is an object of the adapter around a native canvas, which is told the direction directly: the adapter
// does not hand it over before a text is measured, if it hands it over at all.
export function setContextDirection (context: CanvasRenderingContext2D, direction: 'ltr' | 'rtl'): void {
    context.direction = direction;

    const nativeCanvas = nativeCanvasOf(context);
    if (nativeCanvas && typeof nativeCanvas.getTextDirection === 'function') {
        nativeCanvas.direction = direction;
    }
}

// Whether a canvas context lays a text out in the direction that `setContextDirection` set on it.
// The context of a browser has the property on its prototype. A native canvas is asked for the direction in effect: the
// canvas of a platform that takes no direction keeps the one it takes by itself and answers 'inherit'.
export function contextTakesDirection (context: CanvasRenderingContext2D): boolean {
    const nativeCanvas = nativeCanvasOf(context);
    if (nativeCanvas && typeof nativeCanvas.getTextDirection === 'function') {
        return nativeCanvas.getTextDirection() === context.direction;
    }

    try {
        for (let prototype = Object.getPrototypeOf(context); prototype !== null; prototype = Object.getPrototypeOf(prototype)) {
            if (Object.prototype.hasOwnProperty.call(prototype, 'direction')) {
                return true;
            }
        }
    } catch (e) {
        // a context that cannot be looked at is left alone
        return true;
    }

    return false;
}

// Literal replaced by the rtl-text module override, so Rollup can remove the guarded code.
export const RTL_ENABLED: boolean = true;
