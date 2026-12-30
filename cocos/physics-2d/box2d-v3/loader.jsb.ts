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

import type { Box2D3Api, Box2D3Scratch } from './api';

declare const b2v3jsb: Box2D3Api | undefined;

export function loadBox2D3 (): Box2D3Api {
    if (typeof b2v3jsb === 'undefined' || typeof b2v3jsb?.b2v3_worldCreate !== 'function') {
        throw new Error('Box2D v3 JSB is missing. Rebuild the native project with USE_BOX2D_V3 enabled.');
    }
    return b2v3jsb;
}

export function createScratch (_api: Box2D3Api, bytes: number): Box2D3Scratch {
    const buffer = new ArrayBuffer(bytes);
    return { address: buffer, buffer, byteOffset: 0 };
}
