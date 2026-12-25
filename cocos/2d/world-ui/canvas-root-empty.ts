/*
 Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.

 http://www.cocos.com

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

import type { Graphics } from '../components/graphics';
import { RenderRoot2D } from '../framework/render-root-2d';

export const CanvasSpace = { SCREEN: 0, WORLD: 1 } as const;
export type CanvasSpace = (typeof CanvasSpace)[keyof typeof CanvasSpace];

declare abstract class CanvasRootStub extends RenderRoot2D {
    public space: CanvasSpace;
    protected _alternateLayout: unknown;
    protected _prepareWorldSpace (): void;
}

// Compile-time substitution for screen-only builds.
export const CanvasRoot: typeof CanvasRootStub = RenderRoot2D as unknown as typeof CanvasRootStub;
export type CanvasRoot = CanvasRootStub;
export const syncWorldGraphics: ((graphics: Graphics) => void) | null = null;
