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
import type { IWebGLGPUBuffer } from './webgl/webgl-gpu-objects';
import type { IWebGL2GPUBuffer } from './webgl2/webgl2-gpu-objects';

// 部分上传按字节计数，保留源视图的起点，避免复制或读到相邻数据。
export function getGLBufferUploadView (source: ArrayBuffer | ArrayBufferView, size: number): Uint8Array {
    let byteLength = source.byteLength;
    byteLength = byteLength < size ? byteLength : size;
    return ArrayBuffer.isView(source)
        ? new Uint8Array(source.buffer, source.byteOffset, byteLength)
        : new Uint8Array(source, 0, byteLength);
}

// Read back while still bound. A lost context can return null instead of a byte count.
export function updateGLBufferSize (gl: WebGLRenderingContext, buffer: IWebGLGPUBuffer | IWebGL2GPUBuffer): void {
    buffer.size = (gl.getBufferParameter(buffer.glTarget, WebGLConstants.BUFFER_SIZE) as number | null) ?? 0;
}

// Only query on demand. Ordinary buffer creation must not wait for a GL round trip.
export function isGLBufferAllocated (
    gl: WebGLRenderingContext,
    target: GLenum,
    handle: WebGLBuffer | null,
    size: number,
    viewOffset?: number,
): boolean {
    if (!target) return true;
    // A view can outlive its parent. Binding a deleted handle would query the previous binding.
    if (!handle || (viewOffset !== undefined && !gl.isBuffer(handle))) return false;
    const binding = target === WebGLConstants.ARRAY_BUFFER ? WebGLConstants.ARRAY_BUFFER_BINDING
        : target === WebGLConstants.ELEMENT_ARRAY_BUFFER ? WebGLConstants.ELEMENT_ARRAY_BUFFER_BINDING : WebGLConstants.UNIFORM_BUFFER_BINDING;
    // The element binding belongs to the current VAO. Restore it even if the query fails.
    const previous = gl.getParameter(binding) as WebGLBuffer | null;
    gl.bindBuffer(target, handle);
    try {
        const bytes = gl.getBufferParameter(target, WebGLConstants.BUFFER_SIZE) as number | null;
        return typeof bytes === 'number' && (viewOffset === undefined ? bytes === size : bytes >= viewOffset + size);
    } finally {
        gl.bindBuffer(target, previous);
    }
}
