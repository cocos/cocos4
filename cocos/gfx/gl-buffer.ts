/*
 Copyright (c) 2020-2023 Xiamen Yaji Software Co., Ltd.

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

import { WebGLConstants } from './gl-constants';

// Only query on demand. Ordinary buffer creation must not wait for a GL round trip.
export function isGLBufferAllocated (
    gl: WebGLRenderingContext,
    target: GLenum,
    handle: WebGLBuffer | null,
    size: number,
    viewOffset?: number,
): boolean {
    if (!target) return true;
    if (!handle) return false;
    const binding = target === WebGLConstants.ARRAY_BUFFER ? WebGLConstants.ARRAY_BUFFER_BINDING
        : target === WebGLConstants.ELEMENT_ARRAY_BUFFER ? WebGLConstants.ELEMENT_ARRAY_BUFFER_BINDING : WebGLConstants.UNIFORM_BUFFER_BINDING;
    // The element binding belongs to the current VAO. Restore it even if the query fails.
    const previous = gl.getParameter(binding) as WebGLBuffer | null;
    gl.bindBuffer(target, handle);
    try {
        const bytes = gl.getBufferParameter(target, WebGLConstants.BUFFER_SIZE) as number | null;
        return viewOffset === undefined ? bytes === size : bytes !== null && bytes >= viewOffset + size;
    } finally {
        gl.bindBuffer(target, previous);
    }
}
