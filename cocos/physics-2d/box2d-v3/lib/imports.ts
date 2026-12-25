/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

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

import { log, warn } from '../../../core';

/*
 * The standalone Emscripten reactor uses these imports for profiling and
 * diagnostics. Refresh views for each call because the heap can grow.
 */
export function createBox2D3Imports (getMemory: () => WebAssembly.Memory): WebAssembly.Imports {
    return {
        env: {
            emscripten_notify_memory_growth (): void {
                // All memory views are created from the current heap buffer.
            },
        },
        wasi_snapshot_preview1: {
            proc_exit (status: number): never {
                throw new Error(`Box2D v3 WASM exited with status ${status}.`);
            },
            clock_time_get (clock: number, _precision: unknown, output: number): number {
                const time = clock === 0 || typeof performance === 'undefined' ? Date.now() : performance.now();
                const nanoseconds = Math.floor(time * 1e6);
                const view = new DataView(getMemory().buffer);
                view.setUint32(output, nanoseconds % 0x100000000, true);
                view.setUint32(output + 4, Math.floor(nanoseconds / 0x100000000), true);
                return 0;
            },
            fd_write (fd: number, vectors: number, count: number, written: number): number {
                const buffer = getMemory().buffer;
                const view = new DataView(buffer);
                let length = 0;
                let message = '';
                for (let i = 0; i < count; ++i) {
                    const address = vectors + i * 8;
                    const start = view.getUint32(address, true);
                    const size = view.getUint32(address + 4, true);
                    const bytes = new Uint8Array(buffer, start, size);
                    for (const byte of bytes) {
                        message += String.fromCharCode(byte);
                    }
                    length += size;
                }
                message = message.trim();
                if (message.length) {
                    if (fd === 2) {
                        warn(message);
                    } else {
                        log(message);
                    }
                }
                view.setUint32(written, length, true);
                return 0;
            },
        },
    };
}
